import type { Prisma } from "../../../generated/prisma";
import { normalizeEmailLocale } from "~/lib/email-locale";
import {
  effectiveNotificationPreference,
  isNotificationCategory,
  legacyNotificationTopic,
  notificationCategory,
  notificationLockFor,
} from "~/lib/notification-categories";
import { db } from "~/server/db";
<<<<<<< HEAD
import { deferUntilCommit, isLivePrismaClient } from "~/server/db-scope";
=======
import { deferUntilCommit } from "~/server/db-scope";
import { EMAIL_NOTIFICATIONS_SETTING_LOCK } from "~/server/lock-keys";
>>>>>>> 66dacddf5 (fix(server): resolve post-#1545 reliability, transaction, worker, and error-boundary bugs)
import { monthlyHoursCategory } from "~/server/monthly-hours";
import { admitMonthlyHoursDelivery } from "~/server/monthly-hours-delivery";
import {
  admitSchoolHoursDelivery,
  finishSchoolHoursDelivery,
  schoolHoursCategory,
  schoolHoursDeliveryCopy,
  type SchoolHoursAdmissionOutcome,
} from "~/server/school-hours-delivery";
import {
  inTransaction,
  lockEntity,
  safeErrorMeta,
} from "~/server/transactions";
import { schoolCalendarEmailEligible } from "../school-calendar-notifications";
import { accountRequirementsEmailCopy } from "./account-requirements-copy";
import { ACCOUNT_REQUIREMENTS_CATEGORY } from "./account-requirements-reminder";
import {
  admitAccountRequirementsDelivery,
  finishAccountRequirementsDelivery,
  type AccountRequirementsAdmissionOutcome,
} from "./account-requirements-reminders";
import {
  CHANNEL_CONCURRENCY,
  emailDeliveryPriorityRank,
  partitionDeliveryLanes,
} from "./delivery-priority";
import {
  admitIdentityNotice,
  admitReminderNotice,
  finishIdentityNotice,
  type ReminderAdmissionOutcome,
} from "./identity-notice-admission";
import { notificationEmailContent } from "./notification-copy";
import {
  canReceiveAnnouncementNotice,
  canReceiveTutorInterviewNotice,
  eligibleReviewRecipient,
  isAnnouncementEvent,
  isTutorInterviewEvent,
  notificationEmailDetail,
} from "./notification-policy";
import { verifiedRecipientEmailLocale } from "./recipient-locale";
import {
  admitRequestDelivery,
  finishRequestDelivery,
  requestServiceCategory,
  type RequestDeliveryAdmissionOutcome,
} from "./request-notice";
import { requestNoticeEmailCopy } from "./request-notice-copy";
import { emailSender, isEmailDeliveryAvailable } from "./sender";
import { notificationUnsubscribeUrl } from "./unsubscribe-token";
import { emailOrigin, emailUrl, notificationDestination } from "./urls";
import { weeklyScheduleEmailCopy } from "./weekly-schedule-copy";
import { WEEKLY_SCHEDULE_CATEGORY } from "./weekly-schedule-reminder";
import {
  admitWeeklyScheduleDelivery,
  finishWeeklyScheduleDelivery,
  type WeeklyScheduleAdmissionOutcome,
} from "./weekly-schedule-reminders";

export type NotificationWorkerGlobalState = typeof globalThis & {
  notificationWorker?: ReturnType<typeof setInterval>;
  notificationWorkerToken?: symbol;
  notificationWorkerShutdown?: boolean;
  notificationWorkerActiveTick?: Promise<void>;
  notificationWorkerRunning?: boolean;
  notificationNextDrainAt?: number;
  notificationNextProbeAt?: number;
  notificationLastDrainIdle?: boolean;
  notificationWakeGeneration?: number;
  notificationWakePending?: boolean;
  notificationFollowUpTimer?: ReturnType<typeof setTimeout>;
  notificationInitialTimer?: ReturnType<typeof setTimeout>;
  notificationRunNow?: () => void;
};

/** Shared process-wide worker state stored under exact `globalThis` keys. */
export const notificationWorkerState =
  globalThis as NotificationWorkerGlobalState;

const deliveryUserInclude = {
  emails: true,
  notificationPreferences: true,
  schoolDeparture: { select: { reason: true } },
  tutor: { select: { status: true } },
} satisfies Prisma.UserInclude;
const deliveryRowInclude = {
  user: {
    include: deliveryUserInclude,
  },
} satisfies Prisma.EmailDeliveryInclude;

type ClaimedRow = { id: string; leaseUntil: Date; attemptId: string | null };
type LoadedDeliveryUser = Omit<
  Prisma.UserGetPayload<{ include: typeof deliveryUserInclude }>,
  "passwordHash"
>;
type LoadedDeliveryRow = Omit<
  Prisma.EmailDeliveryGetPayload<{ include: typeof deliveryRowInclude }>,
  "user"
> & {
  user: LoadedDeliveryUser | null;
};
type ProgramSettingsSnapshot = Awaited<
  ReturnType<typeof db.programSettings.findUnique>
>;

/**
 * Execute an already-admitted SMTP send and record its provider outcome
 * separately from any database completion error so accepted mail is never
 * misclassified as a transport failure or replayed.
 */
export async function executeAdmittedSend(options: {
  label: string;
  send: () => Promise<void>;
  finish: (accepted: boolean) => Promise<unknown>;
  propagateCompletionError?: boolean;
}): Promise<void> {
  let accepted = false;
  try {
    await options.send();
    accepted = true;
  } catch (error) {
    console.error(
      `[email-notifications] ${options.label} SMTP send failed`,
      safeErrorMeta(error),
    );
  }
  if (!options.propagateCompletionError) {
    await options.finish(accepted);
    return;
  }
  try {
    await options.finish(accepted);
  } catch (error) {
    console.error(
      "[email-notifications] completion failed after SMTP admission",
      safeErrorMeta(error),
    );
    throw new Error(
      "Email completion failed; retained admitted delivery evidence.",
    );
  }
}

async function processSpecializedCategory(
  row: LoadedDeliveryRow,
  claim: ClaimedRow,
): Promise<{ handled: boolean; processed: boolean }> {
  const { id, leaseUntil, attemptId } = claim;

  if (row.category === schoolHoursCategory) {
    const schoolHoursOutcome: SchoolHoursAdmissionOutcome = {};
    const admitted = await admitSchoolHoursDelivery(
      db,
      id,
      leaseUntil,
      attemptId,
      schoolHoursOutcome,
    );
    if (!admitted?.row.attemptId) {
      return {
        handled: true,
        processed: Boolean(schoolHoursOutcome.terminal),
      };
    }
    const admittedAttemptId = admitted.row.attemptId;
    await executeAdmittedSend({
      label: "school-hours",
      send: async () => {
        const locale = await verifiedRecipientEmailLocale(
          db,
          admitted.row.recipient,
        );
        await emailSender.send({
          category: "PROGRAM",
          to: admitted.row.recipient,
          messageId: `<school-hours-${id}@shbs-notifications>`,
          ...schoolHoursDeliveryCopy(admitted, locale),
        });
      },
      finish: (accepted) =>
        finishSchoolHoursDelivery(db, id, admittedAttemptId, accepted),
    });
    return { handled: true, processed: true };
  }

  if (row.category === monthlyHoursCategory) {
    // Monthly overview emails have been retired; admitMonthlyHoursDelivery marks
    // any leftover historical rows SKIPPED (WORKFLOW_REPLACED) without sending.
    await admitMonthlyHoursDelivery(db, id, leaseUntil, attemptId);
    return { handled: true, processed: true };
  }

  if (row.category === requestServiceCategory) {
    // Preserve the lease/fence from the UPDATE itself. A paused older candidate
    // must not borrow a newer worker's lease from this later row read.
    const requestOutcome: RequestDeliveryAdmissionOutcome = {};
    const admitted = await admitRequestDelivery(
      db,
      id,
      leaseUntil,
      attemptId,
      requestOutcome,
    );
    if (!admitted?.row.attemptId) {
      return {
        handled: true,
        processed: Boolean(requestOutcome.terminal),
      };
    }
    const admittedAttemptId = admitted.row.attemptId;
    await executeAdmittedSend({
      label: "request-service",
      send: () =>
        emailSender.send({
          category: "PROGRAM",
          to: admitted.row.recipient,
          messageId: `<account-notice-${id}@shbs-notifications>`,
          ...requestNoticeEmailCopy(
            admitted.row,
            admitted.verified,
            admitted.appealUrl,
            admitted.locale,
          ),
        }),
      finish: (accepted) =>
        finishRequestDelivery(db, id, admittedAttemptId, accepted),
    });
    return { handled: true, processed: true };
  }

  if (row.category === ACCOUNT_REQUIREMENTS_CATEGORY) {
    // Validate AUTH_URL origin before admission so bad origin configuration
    // releases the lease without spending the single weekly attempt.
    emailOrigin();
    const accountOutcome: AccountRequirementsAdmissionOutcome = {};
    const admitted = await admitAccountRequirementsDelivery(
      db,
      id,
      leaseUntil,
      attemptId,
      accountOutcome,
    );
    if (!admitted) {
      return {
        handled: true,
        processed: Boolean(accountOutcome.terminal && !accountOutcome.deferred),
      };
    }
    await executeAdmittedSend({
      label: "account-requirements",
      propagateCompletionError: true,
      send: async () => {
        const link = emailUrl(admitted.evaluation.destination);
        await emailSender.send({
          category: "PROGRAM",
          to: admitted.recipient,
          messageId: `<account-requirements-${id}@shbs-notifications>`,
          ...accountRequirementsEmailCopy({
            missingFields: admitted.evaluation.missingFields,
            missingPolicies: admitted.evaluation.missingPolicies,
            link,
            createdAt: admitted.createdAt,
            timeZone: admitted.timeZone,
            locale: admitted.evaluation.locale,
          }),
        });
      },
      finish: (accepted) =>
        finishAccountRequirementsDelivery(db, id, admitted.attemptId, accepted),
    });
    return { handled: true, processed: true };
  }

  if (row.category === WEEKLY_SCHEDULE_CATEGORY) {
    // Validate AUTH_URL origin and unsubscribe token signing before admission so
    // misconfiguration releases the lease without spending the single weekly attempt.
    emailOrigin();
    const unsubscribeUrl = notificationUnsubscribeUrl(id);
    const weeklyOutcome: WeeklyScheduleAdmissionOutcome = {};
    const admitted = await admitWeeklyScheduleDelivery(
      db,
      id,
      leaseUntil,
      attemptId,
      weeklyOutcome,
    );
    if (!admitted) {
      return {
        handled: true,
        processed: Boolean(weeklyOutcome.terminal && !weeklyOutcome.deferred),
      };
    }
    await executeAdmittedSend({
      label: "weekly-schedule",
      propagateCompletionError: true,
      send: async () => {
        const link = emailUrl(admitted.evaluation.destination);
        await emailSender.send({
          category: "PROGRAM",
          to: admitted.recipient,
          messageId: `<weekly-schedule-${id}@shbs-notifications>`,
          ...weeklyScheduleEmailCopy({
            weekStartDate: admitted.weekStartDate,
            weekEndDate: admitted.weekEndDate,
            roleScope: admitted.evaluation.roleScope,
            items: admitted.evaluation.items,
            truncatedCount: admitted.evaluation.truncatedCount,
            calendarNotices: admitted.evaluation.calendarNotices,
            pendingRescheduleCount: admitted.evaluation.pendingRescheduleCount,
            link,
            createdAt: admitted.createdAt,
            timeZone: admitted.timeZone,
            locale: admitted.evaluation.locale,
            unsubscribeUrl,
            requiredByProgram: admitted.requiredByProgram,
            sessionResponseWindowHours: admitted.sessionResponseWindowHours,
            meetingExcuseCutoffMinutes: admitted.meetingExcuseCutoffMinutes,
          }),
        });
      },
      finish: (accepted) =>
        finishWeeklyScheduleDelivery(db, id, admitted.attemptId, accepted),
    });
    return { handled: true, processed: true };
  }

  return { handled: false, processed: false };
}

async function processGenericCategory(
  row: LoadedDeliveryRow,
  claim: ClaimedRow,
  category: "SECURITY" | "PROGRAM",
  current: ProgramSettingsSnapshot,
): Promise<boolean> {
  const { id, leaseUntil, attemptId } = claim;
  // Security notices are essential, including legacy emailSecurity=false. An
  // ordinary row with no account fails closed rather than taking a request path.
  const essential = row.category === "security";
  const user = row.user;
  const review = row.category === "review";
  const reminder = row.category === "reminder";
  const topic = isNotificationCategory(row.preferenceTopic)
    ? row.preferenceTopic
    : (legacyNotificationTopic(row.category) ??
      notificationCategory(row.event, undefined, row.destination));
  const preference = essential
    ? true
    : user && isNotificationCategory(row.preferenceTopic)
      ? effectiveNotificationPreference(
          user,
          topic,
          user.notificationPreferences,
          current?.notificationLocks,
        ).emailEnabled
      : notificationLockFor(current?.notificationLocks, topic).emailLocked ||
        (review
          ? user?.emailReviewRequests
          : reminder
            ? user?.emailEventReminders
            : row.category === "messages"
              ? user?.emailMessages
              : user?.emailInfo);
  const owned = user?.emails.some(
    (address) =>
      address.email === row.recipient &&
      address.verifiedAt &&
      (address.email === user.email || user.emailSecondaryRecipients),
  );
  // Reminder source/occurrence eligibility is validated once inside
  // `admitReminderNotice` under authoritative source locks (no duplicate pre-scan).
  if (
    !user ||
    user.mergedIntoId ||
    user.recoveryVoidedAt ||
    (!essential && !current?.emailNotificationsEnabled) ||
    !preference ||
    (review && !eligibleReviewRecipient(user, row.event)) ||
    (isTutorInterviewEvent(row.event) &&
      !canReceiveTutorInterviewNotice(user)) ||
    (isAnnouncementEvent(row.event) &&
      !canReceiveAnnouncementNotice(user, row.destination)) ||
    // Generic historical mail retains its safe home-link fallback. Newly
    // detailed staff facts must not follow an account after staff access ends.
    (!essential &&
      !isAnnouncementEvent(row.event) &&
      notificationEmailDetail(row.event, row.context) &&
      row.destination?.startsWith("/admin") &&
      (user.suspendedAt ||
        !["HEAD", "ADMIN", "COORDINATOR"].includes(user.role))) ||
    (!owned && !row.previousPrimary) ||
    !(await schoolCalendarEmailEligible(db, row))
  ) {
    await db.emailDelivery.updateMany({
      where: {
        id,
        leaseUntil,
        attemptId,
        status: { in: ["PENDING", "SENDING"] },
      },
      data: {
        status: "SKIPPED",
        completedAt: new Date(),
        leaseUntil: null,
      },
    });
    return true;
  }
  // Build before admission: bad origin/token/setup errors propagate to
  // processClaimedRow to release the lease cleanly without spending attempts.
  const link = emailUrl(
    notificationDestination(row.category, row.event, row.destination, user.role),
  );
  const timeZone = current?.timeZone ?? "Asia/Shanghai";
  const requiredEmail =
    !essential &&
    notificationLockFor(current?.notificationLocks, topic).emailLocked;
  const locale = normalizeEmailLocale(user.emailLocale);
  // Only account notification classes receive this scoped preference capability;
  // the unsubscribe handler retains the administrator's category requirements.
  const unsubscribeUrl = [
    "messages",
    "info",
    "information",
    "review",
    "reminder",
  ].includes(row.category)
    ? notificationUnsubscribeUrl(id)
    : undefined;
  const content = notificationEmailContent({
    event: row.event,
    context: row.context,
    createdAt: row.createdAt,
    timeZone,
    category: row.category,
    link,
    unsubscribeUrl,
    locale,
    requiredByProgram: requiredEmail,
  });
  let transportAttempt: string | null = null;
  if (!essential) {
    const admissionOutcome: ReminderAdmissionOutcome = {};
    transportAttempt = reminder
      ? await admitReminderNotice(
          db,
          id,
          leaseUntil,
          attemptId,
          row,
          admissionOutcome,
        )
      : await admitIdentityNotice(
          db,
          id,
          leaseUntil,
          attemptId,
          admissionOutcome,
        );
    if (!transportAttempt) {
      // Terminal skips/cancellations/failures made forward progress so
      // drainNotificationQueue can continue through a backlog; contention
      // deferrals leave processed unchanged to prevent hot-looping.
      return Boolean(admissionOutcome.terminal && !admissionOutcome.deferred);
    }
  }
  const send = () =>
    emailSender.send({
      category,
      to: row.recipient,
      messageId: `<account-notice-${id}@shbs-notifications>`,
      ...content,
    });
  if (transportAttempt) {
    const attempt = transportAttempt;
    await executeAdmittedSend({
      label: "optional",
      propagateCompletionError: true,
      send,
      finish: (accepted) => finishIdentityNotice(db, id, attempt, accepted),
    });
    return true;
  }
  // Essential (category === "security") path: only an actual SMTP send failure
  // consumes the retry budget; pre-send setup errors already propagated out.
  try {
    await send();
  } catch (error) {
    console.error(
      "[email-notifications] security delivery attempt failed",
      safeErrorMeta(error),
    );
    // Store a safe diagnostic, never provider exceptions containing addresses or credentials.
    const attempts = row.attempts + 1;
    await db.emailDelivery.updateMany({
      where: { id, leaseUntil, attemptId, status: "PENDING" },
      data: {
        status: attempts >= 5 ? "FAILED" : "PENDING",
        attempts,
        leaseUntil: null,
        availableAt: new Date(Date.now() + 60_000 * 2 ** attempts),
        lastError: "Email delivery failed; check the configured transport.",
      },
    });
    return false;
  }
  // Opt-out can cancel a leased row while SMTP is in flight. Do not resurrect
  // that cancellation when this attempt eventually completes or fails.
  await db.emailDelivery.updateMany({
    where: { id, leaseUntil, attemptId, status: "PENDING" },
    data: {
      status: "SENT",
      completedAt: new Date(),
      leaseUntil: null,
      attempts: { increment: 1 },
      lastError: null,
    },
  });
  return true;
}

/** SKIP LOCKED gives concurrent workers disjoint leases. Generic transport has
 * one admitted attempt; abandoned sends remain uncertain instead of replaying.
 * Request/report categories retain their owning admission protocol. */
export async function deliverNotifications(limit = 10, deadline?: number) {
  // Defer the entire lease/send/status workflow, otherwise a deferred SMTP call would
  // mark an outbox row SENT before transport actually accepted it.
  if (
    deferUntilCommit(async () => {
      await deliverNotifications(limit);
    })
  ) {
    return 0;
  }
  const securityAvailable = isEmailDeliveryAvailable("SECURITY");
  const programAvailable = isEmailDeliveryAvailable("PROGRAM");
  const now = new Date();
  const abandonedWhere: Prisma.EmailDeliveryWhereInput = {
    category: {
      notIn: [
        "security",
        requestServiceCategory,
        monthlyHoursCategory,
        schoolHoursCategory,
      ],
    },
    attemptStartedAt: { not: null },
    OR: [
      { status: "PENDING" },
      {
        status: "SENDING",
        OR: [{ leaseUntil: null }, { leaseUntil: { lte: now } }],
      },
    ],
  };
  let shouldFreezeAbandoned = true;
  let hasClaimable = securityAvailable || programAvailable;
  // Cheap read-only idle guard: only treat immediately claimable (on an available
  // transport channel, excluding recovery-cancelled rows) or abandoned admitted
  // rows as actionable so unavailable-channel, cancelled, or retrying backoff rows
  // do not defeat adaptive idle backoff or trigger spurious updateMany self-echoes.
  if (typeof db.emailDelivery.findFirst === "function") {
    // On a full Prisma client (`$transaction` + `$queryRaw` present), probe
    // each active status separately via scalar LIMIT 1 subqueries so PostgreSQL
    // uses the partial active index (`EmailDelivery_active_availableAt_idx`)
    // instead of a Seq Scan over historical SENT/SKIPPED rows, while also
    // gating on transport availability, excluding recovery-cancelled rows, and
    // detecting abandoned admitted rows in one single round-trip.
    if (isLivePrismaClient(db)) {
      const [check] = await db.$queryRaw<
        Array<{ hasClaimable?: boolean; hasAbandoned?: boolean }>
      >`
        SELECT
          (
            (
              SELECT 1 FROM "EmailDelivery" d
              WHERE d.status = 'PENDING'
                AND d."availableAt" <= ${now}
                AND ((d.category = 'security' AND ${securityAvailable})
                  OR (d.category <> 'security' AND ${programAvailable}))
                AND (d."leaseUntil" IS NULL OR d."leaseUntil" <= ${now})
                AND NOT EXISTS (
                  SELECT 1 FROM "RecoveryDeliveryEffect" e
                  JOIN "RecoveryDeliveryCancellation" c ON c."effectId" = e.id
                  WHERE e."deliveryId" = d.id
                )
              ORDER BY d."availableAt" ASC
              LIMIT 1
            ) IS NOT NULL
            OR (
              SELECT 1 FROM "EmailDelivery" d
              WHERE d.status = 'SENDING'
                AND d.category IN ('request_service', 'monthly_hours', 'school_hours')
                AND ${programAvailable}
                AND d."availableAt" <= ${now}
                AND (d."leaseUntil" IS NULL OR d."leaseUntil" <= ${now})
                AND NOT EXISTS (
                  SELECT 1 FROM "RecoveryDeliveryEffect" e
                  JOIN "RecoveryDeliveryCancellation" c ON c."effectId" = e.id
                  WHERE e."deliveryId" = d.id
                )
              ORDER BY d."availableAt" ASC
              LIMIT 1
            ) IS NOT NULL
          ) AS "hasClaimable",
          (
            (
              SELECT 1 FROM "EmailDelivery" d
              WHERE d.status = 'PENDING'
                AND d."attemptStartedAt" IS NOT NULL
                AND d.category NOT IN ('security', 'request_service', 'monthly_hours', 'school_hours')
              LIMIT 1
            ) IS NOT NULL
            OR (
              SELECT 1 FROM "EmailDelivery" d
              WHERE d.status = 'SENDING'
                AND d."attemptStartedAt" IS NOT NULL
                AND d.category NOT IN ('security', 'request_service', 'monthly_hours', 'school_hours')
                AND (d."leaseUntil" IS NULL OR d."leaseUntil" <= ${now})
              LIMIT 1
            ) IS NOT NULL
          ) AS "hasAbandoned"
      `;
      if (
        check &&
        typeof check.hasClaimable === "boolean" &&
        typeof check.hasAbandoned === "boolean"
      ) {
        hasClaimable = check.hasClaimable;
        shouldFreezeAbandoned = check.hasAbandoned;
        if (!hasClaimable && !shouldFreezeAbandoned) {
          notificationWorkerState.notificationLastDrainIdle = true;
          return 0;
        }
      }
    } else {
      const actionableBranches: Prisma.EmailDeliveryWhereInput[] = [];
      if (securityAvailable && programAvailable) {
        actionableBranches.push({
          availableAt: { lte: now },
          AND: [
            {
              OR: [
                { status: "PENDING" },
                {
                  status: "SENDING",
                  category: {
                    in: [
                      requestServiceCategory,
                      monthlyHoursCategory,
                      schoolHoursCategory,
                    ],
                  },
                },
              ],
            },
            {
              OR: [{ leaseUntil: null }, { leaseUntil: { lte: now } }],
            },
          ],
        });
      } else if (securityAvailable) {
        actionableBranches.push({
          category: "security",
          status: "PENDING",
          availableAt: { lte: now },
          OR: [{ leaseUntil: null }, { leaseUntil: { lte: now } }],
        });
      } else if (programAvailable) {
        actionableBranches.push({
          category: { not: "security" },
          availableAt: { lte: now },
          AND: [
            {
              OR: [
                { status: "PENDING" },
                {
                  status: "SENDING",
                  category: {
                    in: [
                      requestServiceCategory,
                      monthlyHoursCategory,
                      schoolHoursCategory,
                    ],
                  },
                },
              ],
            },
            {
              OR: [{ leaseUntil: null }, { leaseUntil: { lte: now } }],
            },
          ],
        });
      }
      actionableBranches.push(abandonedWhere);
      const hasActionable = await db.emailDelivery.findFirst({
        where: { OR: actionableBranches },
        select: { id: true },
      });
      if (!hasActionable) {
        notificationWorkerState.notificationLastDrainIdle = true;
        return 0;
      }
    }
  }
  notificationWorkerState.notificationLastDrainIdle = false;
  // An admitted optional send is never fresh SMTP work, even when an older
  // worker returned it to PENDING after transport or abandoned its lease.
  if (shouldFreezeAbandoned) {
    await db.emailDelivery.updateMany({
      where: {
        category: {
          notIn: [
            "security",
            requestServiceCategory,
            monthlyHoursCategory,
            schoolHoursCategory,
          ],
        },
        attemptStartedAt: { not: null },
        OR: [
          { status: "PENDING" },
          {
            status: "SENDING",
            OR: [{ leaseUntil: null }, { leaseUntil: { lte: new Date() } }],
          },
        ],
      },
      data: {
        status: "UNCERTAIN",
        leaseUntil: null,
        lastError:
          "Transport admission ended without a recorded delivery outcome.",
      },
    });
  }
  if (!hasClaimable || (!securityAvailable && !programAvailable)) return 0;
  let settings = await db.programSettings.findUnique({
    where: { id: "program" },
  });
  if (!settings?.emailNotificationsEnabled) {
    if (typeof (db as { $transaction?: unknown }).$transaction === "function") {
      settings = await inTransaction(db, async (tx) => {
        await lockEntity(tx, EMAIL_NOTIFICATIONS_SETTING_LOCK);
        const current = await tx.programSettings.findUnique({
          where: { id: "program" },
        });
        if (!current?.emailNotificationsEnabled) {
          await tx.emailDelivery.updateMany({
            where: {
              status: "PENDING",
              category: {
                notIn: ["security", requestServiceCategory, schoolHoursCategory],
              },
            },
            data: {
              status: "SKIPPED",
              completedAt: new Date(),
              leaseUntil: null,
            },
          });
        }
        return current;
      });
    } else {
      await db.emailDelivery.updateMany({
        where: {
          status: "PENDING",
          category: {
            notIn: ["security", requestServiceCategory, schoolHoursCategory],
          },
        },
        data: { status: "SKIPPED", completedAt: new Date(), leaseUntil: null },
      });
    }
  }
  // Freeze the candidate set before updating leases so eligibility changes do
  // not expand a bounded sweep; row locks still give concurrent workers disjoint rows.
  // Priority ordering prevents bulk info/calendar blasts from starving security
  // alerts, essential service mail, or short-window (10m) event reminders.
  const rows = await db.$queryRaw<ClaimedRow[]>`
    WITH candidates AS MATERIALIZED (
      SELECT id FROM "EmailDelivery"
      WHERE (status = 'PENDING'
        OR (status = 'SENDING' AND category IN ('request_service', 'monthly_hours', 'school_hours')))
        AND "availableAt" <= NOW()
        AND ((category = 'security' AND ${securityAvailable})
          OR (category <> 'security' AND ${programAvailable}))
        AND NOT EXISTS(
          SELECT 1 FROM "RecoveryDeliveryEffect" e
          JOIN "RecoveryDeliveryCancellation" c ON c."effectId"=e.id
          WHERE e."deliveryId"="EmailDelivery".id
        )
        AND ("leaseUntil" IS NULL OR "leaseUntil" <= NOW())
      ORDER BY
        CASE category
          WHEN 'security' THEN 0
          WHEN 'request_service' THEN 1
          WHEN 'school_hours' THEN 1
          WHEN 'reminder' THEN 2
          WHEN 'review' THEN 3
          WHEN 'messages' THEN 3
          ELSE 4
        END,
        "createdAt",
        id
      LIMIT ${limit}
      FOR UPDATE SKIP LOCKED
    )
    UPDATE "EmailDelivery" delivery SET "leaseUntil" = NOW() + INTERVAL '5 minutes'
    FROM candidates WHERE delivery.id = candidates.id
    RETURNING delivery.id, delivery."leaseUntil", delivery."attemptId"`;

  const startedIds = new Set<string>();
  let processed = 0;
  const completionState: { error: Error | null } = { error: null };
  const shouldStop = () =>
    Boolean(notificationWorkerState.notificationWorkerShutdown) ||
    Boolean(completionState.error) ||
    (deadline !== undefined && performance.now() >= deadline);

  const processClaimedRow = async (
    claim: ClaimedRow,
    preloadedRow: LoadedDeliveryRow | undefined,
    current: ProgramSettingsSnapshot,
  ) => {
    const { id, leaseUntil, attemptId } = claim;
    try {
      const row =
        preloadedRow ??
        (await db.emailDelivery.findUniqueOrThrow({
          where: { id },
          include: deliveryRowInclude,
        }));
      if (!["PENDING", "SENDING"].includes(row.status)) return;
      // Account security notices are essential; other notifications are program mail.
      const category = row.category === "security" ? "SECURITY" : "PROGRAM";
      if (!isEmailDeliveryAvailable(category)) {
        // Defer unavailable-category notices without consuming a delivery attempt.
        await db.emailDelivery.updateMany({
          where: {
            id,
            leaseUntil,
            attemptId: attemptId ?? null,
            status: { in: ["PENDING", "SENDING"] },
          },
          data: {
            leaseUntil: null,
            availableAt: new Date(Date.now() + 60_000),
          },
        });
        return;
      }
      const specialized = await processSpecializedCategory(row, claim);
      if (specialized.handled) {
        if (specialized.processed) processed++;
        return;
      }
      if (await processGenericCategory(row, claim, category, current)) {
        processed++;
      }
    } catch (rowError) {
      if (
        rowError instanceof Error &&
        rowError.message.startsWith("Email completion failed")
      ) {
        completionState.error ??= rowError;
        return;
      }
      console.error(
        "[email-notifications] isolated row delivery error",
        safeErrorMeta(rowError),
      );
      // Release the lease on transient row errors for this exact unclaimed attempt
      // and back off availability so drainNotificationQueue cannot hot-loop.
      await db.emailDelivery
        .updateMany({
          where: {
            id,
            leaseUntil,
            attemptId,
            status: { in: ["PENDING", "SENDING"] },
          },
          data: {
            leaseUntil: null,
            availableAt: new Date(Date.now() + 60_000),
          },
        })
        .catch(() => undefined);
    }
  };

  try {
    if (rows.length > 0 && !shouldStop()) {
      if (typeof db.emailDelivery.findMany === "function") {
        let loadedRows: LoadedDeliveryRow[] | null = null;
        try {
          loadedRows = await db.emailDelivery.findMany({
            where: { id: { in: rows.map((row) => row.id) } },
            include: deliveryRowInclude,
          });
        } catch (batchReadError) {
          console.error(
            "[email-notifications] batch delivery read failed",
            safeErrorMeta(batchReadError),
          );
          for (const claim of rows) startedIds.add(claim.id);
          await db.emailDelivery
            .updateMany({
              where: {
                status: { in: ["PENDING", "SENDING"] },
                OR: rows.map((row) => ({
                  id: row.id,
                  leaseUntil: row.leaseUntil,
                  attemptId: row.attemptId,
                })),
              },
              data: {
                leaseUntil: null,
                availableAt: new Date(Date.now() + 60_000),
              },
            })
            .catch(() => undefined);
        }
        if (loadedRows) {
          const byId = new Map(loadedRows.map((row) => [row.id, row]));
          // UPDATE ... FROM ... RETURNING does not guarantee ORDER BY order;
          // re-sort deterministically by priority rank, createdAt, id.
          const ordered = rows
            .flatMap((claim) => {
              const row = byId.get(claim.id);
              return row
                ? [
                    {
                      claim,
                      row,
                      id: row.id,
                      category: row.category,
                      userId: row.userId,
                      recipient: row.recipient,
                    },
                  ]
                : [];
            })
            .sort((a, b) => {
              const rankDiff =
                emailDeliveryPriorityRank(a.row.category) -
                emailDeliveryPriorityRank(b.row.category);
              if (rankDiff !== 0) return rankDiff;
              const timeDiff =
                a.row.createdAt.getTime() - b.row.createdAt.getTime();
              if (timeDiff !== 0) return timeDiff;
              return a.row.id.localeCompare(b.row.id);
            });
          const lanes = partitionDeliveryLanes(ordered);
          const runLane = async (buckets: (typeof ordered)[]) => {
            if (!buckets.length) return;
            let cursor = 0;
            const workers = Math.min(CHANNEL_CONCURRENCY, buckets.length);
            await Promise.all(
              Array.from({ length: workers }, async () => {
                for (;;) {
                  if (shouldStop()) return;
                  const bucketIndex = cursor++;
                  const bucket = buckets[bucketIndex];
                  if (!bucket) return;
                  for (const item of bucket) {
                    if (shouldStop()) return;
                    startedIds.add(item.claim.id);
                    await processClaimedRow(item.claim, item.row, settings);
                  }
                }
              }),
            );
          };
          // Run SECURITY and PROGRAM lanes concurrently so slow/timing-out PROGRAM
          // traffic can never stall independent SECURITY deliveries.
          await Promise.all([runLane(lanes.security), runLane(lanes.program)]);
        }
      } else {
        for (const claim of rows) {
          if (shouldStop()) break;
          startedIds.add(claim.id);
          await processClaimedRow(claim, undefined, settings);
        }
      }
    }
  } finally {
    const unprocessed = rows.filter((row) => !startedIds.has(row.id));
    if (unprocessed.length > 0) {
      // Release only the exact unprocessed leases this batch acquired.
      await db.emailDelivery
        .updateMany({
          where: {
            status: { in: ["PENDING", "SENDING"] },
            OR: unprocessed.map((row) => ({
              id: row.id,
              leaseUntil: row.leaseUntil,
              attemptId: row.attemptId,
            })),
          },
          data: { leaseUntil: null },
        })
        .catch((releaseError) => {
          console.error(
            "[email-notifications] failed to release unprocessed leases",
            safeErrorMeta(releaseError),
          );
        });
    }
  }
  if (completionState.error) throw completionState.error;
  return processed;
}

const DRAIN_BUDGET_MS = 20_000;
const DRAIN_BATCH_SIZE = 10;
const DRAIN_MAX_BATCHES = 100;

/** Drain bursts serially in original queue order, preserving security/ordinary
 * fairness. Bound both elapsed admission time and work even with a static clock.
 * An SMTP attempt already in flight may finish after the twenty-second budget. */
export async function drainNotificationQueue(
  sendBatch: (
    limit: number,
    deadline: number,
  ) => Promise<number> = deliverNotifications,
  clock: () => number = () => performance.now(),
) {
  const deadline = clock() + DRAIN_BUDGET_MS;
  let processed = 0;
  for (
    let batch = 0;
    batch < DRAIN_MAX_BATCHES &&
    clock() < deadline &&
    !notificationWorkerState.notificationWorkerShutdown;
    batch++
  ) {
    const count = await sendBatch(DRAIN_BATCH_SIZE, deadline);
    processed += count;
    // Empty/unavailable transport and a partially drained final batch stop here.
    if (count < DRAIN_BATCH_SIZE) break;
  }
  return processed;
}
