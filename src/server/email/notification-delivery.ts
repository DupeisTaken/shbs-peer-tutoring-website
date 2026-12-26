import type { Prisma } from "../../../generated/prisma";
import { db } from "~/server/db";
import { isPgListenerConnected } from "~/server/realtime/notify-bus";
import {
  recordWorkerNextWake,
  recordWorkerProbeFallback,
  recordWorkerStart,
  recordWorkerStop,
  recordWorkerTick,
} from "~/server/observability/worker-monitor";
import {
  parseProgramDateTime,
  programDateKey,
  programDateTimeInput,
} from "~/lib/program-time";
import {
  createSchoolCalendarSnapshot,
  nextCalendarDate,
  type SchoolCalendarOverride,
} from "~/lib/school-calendar";
import { safeErrorMeta } from "~/server/transactions";
import { normalizeEmailLocale } from "~/lib/email-locale";
import { verifiedRecipientEmailLocale } from "./recipient-locale";
import {
  admitIdentityNotice,
  admitReminderNotice,
  finishIdentityNotice,
  type ReminderAdmissionOutcome,
} from "./identity-notice-admission";
import { deferUntilCommit } from "~/server/db-scope";
import { emailSender, isEmailDeliveryAvailable } from "./sender";
import { emailOrigin, emailUrl, notificationDestination } from "./urls";
import { notificationUnsubscribeUrl } from "./unsubscribe-token";
import { notificationEmailContent } from "./notification-copy";
import { requestNoticeEmailCopy } from "./request-notice-copy";
import {
  effectiveNotificationPreference,
  isNotificationCategory,
  legacyNotificationTopic,
  notificationCategory,
  notificationLockFor,
} from "~/lib/notification-categories";
import {
  canReceiveAnnouncementNotice,
  canReceiveTutorInterviewNotice,
  eligibleReviewRecipient,
  isAnnouncementEvent,
  isTutorInterviewEvent,
  notificationEmailDetail,
} from "./notification-policy";
import { queueEventReminders } from "./event-reminders";
import {
  ACCOUNT_REQUIREMENTS_CATEGORY,
  computeNextAccountRequirementsWakeMs,
} from "~/lib/account-requirements-reminder";
import {
  admitAccountRequirementsDelivery,
  finishAccountRequirementsDelivery,
  queueAccountRequirementsReminders,
  type AccountRequirementsAdmissionOutcome,
} from "./account-requirements-reminders";
import { accountRequirementsEmailCopy } from "./account-requirements-copy";
import {
  WEEKLY_SCHEDULE_CATEGORY,
  computeNextWeeklyScheduleWakeMs,
} from "~/lib/weekly-schedule-reminder";
import {
  admitWeeklyScheduleDelivery,
  finishWeeklyScheduleDelivery,
  queueWeeklyScheduleReminders,
  type WeeklyScheduleAdmissionOutcome,
} from "./weekly-schedule-reminders";
import { weeklyScheduleEmailCopy } from "./weekly-schedule-copy";
import {
  remindUpcomingSchoolCalendar,
  schoolCalendarEmailEligible,
} from "../school-calendar-notifications";
import { monthlyHoursCategory } from "~/server/monthly-hours";
import { admitMonthlyHoursDelivery } from "~/server/monthly-hours-delivery";
import {
  schoolHoursCategory,
  admitSchoolHoursDelivery,
  finishSchoolHoursDelivery,
  schoolHoursDeliveryCopy,
} from "~/server/school-hours-delivery";
import {
  admitRequestDelivery,
  finishRequestDelivery,
  requestServiceCategory,
} from "./request-notice";
import { resolveWorkerWakeAfterTick } from "~/server/program/scheduled-refresh-worker";

/**
 * Canonical delivery urgency tier shared by `deliverNotifications`, `resendStuckEmails`,
 * and property tests so security alerts, essential service mail, and short-window
 * reminders never starve behind bulk info/announcement/calendar blasts.
 */
export function emailDeliveryPriorityRank(category: string): number {
  switch (category) {
    case "security":
      return 0;
    case "request_service":
    case "school_hours":
      return 1;
    case "reminder":
      return 2;
    case "review":
    case "messages":
      return 3;
    default:
      return 4;
  }
}

const CHANNEL_CONCURRENCY = 3; // Matches Nodemailer maxConnections in ./sender.ts

/**
 * Partition claimed deliveries into independent SECURITY and PROGRAM transport lanes,
 * grouping rows that share a `userId` (or anonymous recipient) into serial per-recipient
 * buckets so distinct users can saturate the bounded SMTP pool concurrently without
 * breaking mid-batch opt-out/unsubscribe or per-user ordering invariants.
 */
export function partitionDeliveryLanes<
  T extends {
    id: string;
    category: string;
    userId: string | null;
    recipient: string;
  },
>(items: readonly T[]): { security: T[][]; program: T[][] } {
  const securityBuckets = new Map<string, T[]>();
  const programBuckets = new Map<string, T[]>();
  const security: T[][] = [];
  const program: T[][] = [];
  for (const item of items) {
    const isSecurity = item.category === "security";
    const map = isSecurity ? securityBuckets : programBuckets;
    const list = isSecurity ? security : program;
    const key = item.userId ? `user:${item.userId}` : `anon:${item.recipient}`;
    let bucket = map.get(key);
    if (!bucket) {
      bucket = [];
      map.set(key, bucket);
      list.push(bucket);
    }
    bucket.push(item);
  }
  return { security, program };
}

/**
 * Earliest local `YYYY-MM-DD` school-calendar date whose `18:00 prevDay -> 12:00 day`
 * advance reminder window has not already closed at `now`.
 */
export function minEligibleSchoolCalendarDate(
  now: Date,
  timeZone: string,
): string {
  const wall = programDateTimeInput(now, timeZone);
  const today = wall.slice(0, 10);
  return wall >= `${today}T12:00` ? nextCalendarDate(today) : today;
}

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
  )
    return 0;
  // Cheap read-only idle guard: only treat immediately claimable or abandoned
  // admitted rows as actionable so future-scheduled or retrying backoff rows
  // do not defeat adaptive idle backoff in polling fallback mode.
  if (typeof db.emailDelivery.findFirst === "function") {
    const now = new Date();
    const hasActionable = await db.emailDelivery.findFirst({
      where: {
        OR: [
          {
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
          },
          {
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
          },
        ],
      },
      select: { id: true },
    });
    if (!hasActionable) {
      state.notificationLastDrainIdle = true;
      return 0;
    }
  }
  state.notificationLastDrainIdle = false;
  // An admitted optional send is never fresh SMTP work, even when an older
  // worker returned it to PENDING after transport or abandoned its lease.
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
  const settings = await db.programSettings.findUnique({
    where: { id: "program" },
  });
  if (!settings?.emailNotificationsEnabled) {
    await db.emailDelivery.updateMany({
      where: {
        status: "PENDING",
        category: {
          notIn: ["security", requestServiceCategory, schoolHoursCategory],
        },
      },
      data: { status: "SKIPPED", completedAt: new Date() },
    });
  }
  const securityAvailable = isEmailDeliveryAvailable("SECURITY");
  const programAvailable = isEmailDeliveryAvailable("PROGRAM");
  if (!securityAvailable && !programAvailable) return 0;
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
    Boolean(state.notificationWorkerShutdown) ||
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
      if (row.category === schoolHoursCategory) {
        const admitted = await admitSchoolHoursDelivery(
          db,
          id,
          leaseUntil,
          attemptId,
        );
        if (!admitted?.row.attemptId) return;
        let accepted = false;
        try {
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
          accepted = true;
        } catch (error) {
          /* Keep transport diagnostics free of report tokens and addresses. */
          console.error(
            "[email-notifications] school-hours SMTP send failed",
            safeErrorMeta(error),
          );
        }
        await finishSchoolHoursDelivery(
          db,
          id,
          admitted.row.attemptId,
          accepted,
        );
        processed++;
        return;
      }
      if (row.category === monthlyHoursCategory) {
        // Monthly overview emails have been retired; admitMonthlyHoursDelivery marks
        // any leftover historical rows SKIPPED (WORKFLOW_REPLACED) without sending.
        await admitMonthlyHoursDelivery(db, id, leaseUntil, attemptId);
        processed++;
        return;
      }
      if (row.category === requestServiceCategory) {
        // Preserve the lease/fence from the UPDATE itself. A paused older candidate
        // must not borrow a newer worker's lease from this later row read.
        const admitted = await admitRequestDelivery(
          db,
          id,
          leaseUntil,
          attemptId,
        );
        if (!admitted?.row.attemptId) return;
        let accepted = false;
        try {
          await emailSender.send({
            category: "PROGRAM",
            to: admitted.row.recipient,
            messageId: `<account-notice-${id}@shbs-notifications>`,
            ...requestNoticeEmailCopy(
              admitted.row,
              admitted.verified,
              admitted.appealUrl,
              admitted.locale,
            ),
          });
          accepted = true;
        } catch (error) {
          // The provider outcome is recorded separately from a database-completion
          // failure. If recording fails after acceptance, retain SENDING evidence.
          console.error(
            "[email-notifications] request-service SMTP send failed",
            safeErrorMeta(error),
          );
        }
        await finishRequestDelivery(db, id, admitted.row.attemptId, accepted);
        processed++;
        return;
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
          if (accountOutcome.terminal && !accountOutcome.deferred) {
            processed++;
          }
          return;
        }
        let accepted = false;
        try {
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
          accepted = true;
        } catch (error) {
          console.error(
            "[email-notifications] account-requirements SMTP send failed",
            safeErrorMeta(error),
          );
        }
        try {
          await finishAccountRequirementsDelivery(
            db,
            id,
            admitted.attemptId,
            accepted,
          );
        } catch (error) {
          console.error(
            "[email-notifications] completion failed after SMTP admission",
            safeErrorMeta(error),
          );
          throw new Error(
            "Email completion failed; retained admitted delivery evidence.",
          );
        }
        processed++;
        return;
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
          if (weeklyOutcome.terminal && !weeklyOutcome.deferred) {
            processed++;
          }
          return;
        }
        let accepted = false;
        try {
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
          accepted = true;
        } catch (error) {
          console.error(
            "[email-notifications] weekly-schedule SMTP send failed",
            safeErrorMeta(error),
          );
        }
        try {
          await finishWeeklyScheduleDelivery(
            db,
            id,
            admitted.attemptId,
            accepted,
          );
        } catch (error) {
          console.error(
            "[email-notifications] completion failed after SMTP admission",
            safeErrorMeta(error),
          );
          throw new Error(
            "Email completion failed; retained admitted delivery evidence.",
          );
        }
        processed++;
        return;
      }
      let transportAttempt: string | null = null;
      try {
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
            : notificationLockFor(current?.notificationLocks, topic)
                .emailLocked ||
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
          processed++;
          return;
        }
        // Build inside the retry boundary: bad origin configuration releases the lease.
        const link = emailUrl(
          notificationDestination(
            row.category,
            row.event,
            row.destination,
            user.role,
          ),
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
        if (!essential) {
          const reminderOutcome: ReminderAdmissionOutcome = {};
          transportAttempt = reminder
            ? await admitReminderNotice(
                db,
                id,
                leaseUntil,
                attemptId,
                row,
                reminderOutcome,
              )
            : await admitIdentityNotice(db, id, leaseUntil, attemptId);
          if (!transportAttempt) {
            // Terminal reminder skips (expired/invalid) made forward progress so
            // drainNotificationQueue can continue through a backlog; contention
            // deferrals leave processed unchanged to prevent hot-looping.
            if (reminder && reminderOutcome.terminal && !reminderOutcome.deferred) {
              processed++;
            }
            return;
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
          // Record provider acceptance separately from completion failure. A failed
          // database finish retains SENDING evidence and never becomes a false retry.
          let accepted = false;
          try {
            await send();
            accepted = true;
          } catch (error) {
            /* Safe transport outcome only. */
            console.error(
              "[email-notifications] optional SMTP send failed",
              safeErrorMeta(error),
            );
          }
          await finishIdentityNotice(db, id, transportAttempt, accepted);
          processed++;
          return;
        }
        await send();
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
        processed++;
      } catch (error) {
        // Completion may fail after provider acceptance. Never finish that exact
        // admitted attempt again as a transport failure or put it back in PENDING.
        if (transportAttempt) {
          console.error(
            "[email-notifications] completion failed after SMTP admission",
            safeErrorMeta(error),
          );
          throw new Error(
            "Email completion failed; retained admitted delivery evidence.",
          );
        }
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
    !state.notificationWorkerShutdown;
    batch++
  ) {
    const count = await sendBatch(DRAIN_BATCH_SIZE, deadline);
    processed += count;
    // Empty/unavailable transport and a partially drained final batch stop here.
    if (count < DRAIN_BATCH_SIZE) break;
  }
  return processed;
}

const state = globalThis as typeof globalThis & {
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
const SCHOOL_CALENDAR_REMINDER_INTERVAL_MS = 5 * 60_000;
const EVENT_REMINDER_QUEUE_INTERVAL_MS = 2 * 60_000;
const ACCOUNT_REQUIREMENTS_QUEUE_INTERVAL_MS = 5 * 60_000;
const WEEKLY_SCHEDULE_QUEUE_INTERVAL_MS = 5 * 60_000;
const IDLE_DRAIN_STEPS_MS = [30_000, 60_000, 120_000] as const;
const NOTIFY_SAFETY_CAP_MS = 60 * 60_000;

/**
 * Compute the next wake timestamp for recurring tutoring reminders across the next
 * 8 local days, honoring active `SchoolCalendarDay` overrides (`isSchoolDay` and
 * `timetableWeekday`) identically to `queueEventReminders`.
 */
export function computeNextRecurringReminderWakeMs(
  nowMs: number,
  timeZone: string,
  slots: readonly number[],
  calendarOverrides: readonly SchoolCalendarOverride[] = [],
): number | null {
  if (!slots.length) return null;
  const calendar = createSchoolCalendarSnapshot(calendarOverrides);
  let earliest: number | null = null;
  let dateKey = programDateKey(new Date(nowMs), timeZone);
  // Scan 8 local days so every weekday (including +24h lead) is covered.
  for (let offset = 0; offset < 8; offset++) {
    const effectiveWd = calendar.resolve(dateKey).effectiveTimetableWeekday;
    if (effectiveWd !== null) {
      for (const packed of slots) {
        const wd = Math.floor(packed / 1440);
        const startMin = packed % 1440;
        if (wd !== effectiveWd) continue;
        const hh = String(Math.floor(startMin / 60)).padStart(2, "0");
        const mm = String(startMin % 60).padStart(2, "0");
        let startMs: number;
        try {
          startMs = parseProgramDateTime(`${dateKey}T${hh}:${mm}`, timeZone).getTime();
        } catch {
          continue;
        }
        for (const leadMin of [1440, 60]) {
          const dueMs = startMs - leadMin * 60_000;
          const endGraceMs = dueMs + 10 * 60_000;
          if (endGraceMs >= nowMs && startMs > nowMs) {
            const wakeMs = Math.max(nowMs, dueMs);
            if (earliest === null || wakeMs < earliest) earliest = wakeMs;
          }
        }
      }
    }
    dateKey = nextCalendarDate(dateKey);
  }
  return earliest;
}

async function probeNotificationWork(now: Date) {
  const [probe] = await db.$queryRaw<
    {
      timeZone: string;
      emailEnabled: boolean;
      drainDue: boolean;
      nextDrainAt: Date | null;
      earliestCalDate: string | null;
      nextNonRecurringDueAt: Date | null;
      recurringSlots: number[] | null;
      calendarOverrides: SchoolCalendarOverride[] | null;
    }[]
  >`
    WITH settings AS (
      SELECT
        COALESCE("timeZone", 'Asia/Shanghai') AS tz,
        COALESCE("emailNotificationsEnabled", false) AS enabled
      FROM "ProgramSettings"
      WHERE id = 'program'
    ),
    local_now AS (
      SELECT (${now}::timestamptz AT TIME ZONE COALESCE((SELECT tz FROM settings), 'Asia/Shanghai')) AS ts
    ),
    today_local AS (
      SELECT
        to_char(ts::date - 1, 'YYYY-MM-DD') AS override_start_key,
        to_char(ts::date + 8, 'YYYY-MM-DD') AS override_end_key,
        to_char(
          CASE
            WHEN EXTRACT(HOUR FROM ts) >= 12 THEN ts::date + 1
            ELSE ts::date
          END,
          'YYYY-MM-DD'
        ) AS cal_min_date
      FROM local_now
    ),
    non_recurring_starts AS (
      SELECT "interviewAt" AS starts_at FROM "TutorApplication"
      WHERE status = 'INTERVIEW' AND "invalidatedAt" IS NULL AND "interviewCompletedAt" IS NULL
        AND "interviewAt" > ${now}
      UNION ALL
      SELECT date AS starts_at FROM "TutorMeeting"
      WHERE date > ${now}
      UNION ALL
      SELECT "startsAt" AS starts_at FROM "SessionPlanCohort"
      WHERE status = 'SCHEDULED' AND "sourceInvalidated" = false AND "startsAt" > ${now}
    )
    SELECT
      COALESCE((SELECT tz FROM settings), 'Asia/Shanghai') AS "timeZone",
      COALESCE((SELECT enabled FROM settings), false) AS "emailEnabled",
      EXISTS (
        SELECT 1 FROM "EmailDelivery" d
        WHERE (
          (
            (d.status = 'PENDING' OR (d.status = 'SENDING' AND d.category IN ('request_service', 'monthly_hours', 'school_hours')))
            AND d."availableAt" <= ${now}
            AND (d."leaseUntil" IS NULL OR d."leaseUntil" <= ${now})
            AND NOT EXISTS (
              SELECT 1 FROM "RecoveryDeliveryEffect" e
              JOIN "RecoveryDeliveryCancellation" c ON c."effectId" = e.id
              WHERE e."deliveryId" = d.id
            )
          )
          OR (
            d."attemptStartedAt" IS NOT NULL
            AND d.category NOT IN ('security', 'request_service', 'monthly_hours', 'school_hours')
            AND (d.status = 'PENDING' OR (d.status = 'SENDING' AND (d."leaseUntil" IS NULL OR d."leaseUntil" <= ${now})))
          )
        )
      ) AS "drainDue",
      LEAST(
        (SELECT MIN("availableAt") FROM "EmailDelivery" WHERE status IN ('PENDING', 'SENDING') AND "availableAt" > ${now}),
        (SELECT MIN("leaseUntil") FROM "EmailDelivery" WHERE status IN ('PENDING', 'SENDING') AND "leaseUntil" > ${now})
      ) AS "nextDrainAt",
      (
        SELECT MIN(date) FROM "SchoolCalendarDay"
        WHERE active = true AND date >= (SELECT cal_min_date FROM today_local)
      ) AS "earliestCalDate",
      (
        SELECT MIN(due_at)
        FROM (
          SELECT starts_at - INTERVAL '24 hours' AS due_at, starts_at FROM non_recurring_starts
          UNION ALL
          SELECT starts_at - INTERVAL '1 hour' AS due_at, starts_at FROM non_recurring_starts
        ) leads
        WHERE due_at + INTERVAL '10 minutes' >= ${now}
      ) AS "nextNonRecurringDueAt",
      ARRAY(
        SELECT DISTINCT (p."dayOfWeek" * 1440 + p."startMin")::int
        FROM "Pairing" p
        JOIN "Term" t ON t.id = p."termId"
        WHERE p."scheduleConfirmed" = true AND t.active = true
      ) AS "recurringSlots",
      (
        SELECT COALESCE(
          jsonb_agg(
            jsonb_build_object(
              'date', date,
              'isSchoolDay', "isSchoolDay",
              'timetableWeekday', "timetableWeekday",
              'active', active
            )
          ),
          '[]'::jsonb
        )
        FROM "SchoolCalendarDay"
        WHERE active = true
          AND date >= (SELECT override_start_key FROM today_local)
          AND date <= (SELECT override_end_key FROM today_local)
      ) AS "calendarOverrides"`;
  return probe ?? null;
}

/** Clear adaptive idle drain backoff on this instance after queueing new mail or PG NOTIFY. */
export function wakeNotificationWorker(options?: { immediate?: boolean }) {
  state.notificationWakeGeneration =
    (state.notificationWakeGeneration ?? 0) + 1;
  state.notificationNextDrainAt = 0;
  state.notificationNextProbeAt = 0;
  recordWorkerNextWake("notifications", Date.now());
  if (
    options?.immediate &&
    (state.notificationWorker || state.notificationInitialTimer) &&
    !state.notificationWorkerShutdown
  ) {
    if (state.notificationWorkerRunning) {
      state.notificationWakePending = true;
    } else {
      state.notificationRunNow?.();
    }
  }
}

export function startNotificationWorker(options?: {
  initialDelayMs?: number;
}) {
  if (state.notificationWorker || state.notificationInitialTimer) return;
  const workerToken = Symbol("notification-worker");
  state.notificationWorkerToken = workerToken;
  state.notificationWorkerShutdown = false;
  state.notificationWorkerRunning = false;
  state.notificationNextDrainAt = 0;
  state.notificationNextProbeAt = 0;
  state.notificationLastDrainIdle = false;
  state.notificationWakeGeneration = state.notificationWakeGeneration ?? 0;
  state.notificationWakePending = false;
  if (state.notificationFollowUpTimer) {
    clearTimeout(state.notificationFollowUpTimer);
    state.notificationFollowUpTimer = undefined;
  }
  if (state.notificationInitialTimer) {
    clearTimeout(state.notificationInitialTimer);
    state.notificationInitialTimer = undefined;
  }
  recordWorkerStart("notifications", 30_000);
  let running = false;
  let nextCalendarReminderAt = 0;
  let nextEventReminderAt = 0;
  let nextAccountRequirementsAt = 0;
  let nextWeeklyScheduleAt = 0;
  let idleDrainStep = 0;
  const isCurrentWorker = () =>
    state.notificationWorkerToken === workerToken &&
    !state.notificationWorkerShutdown;
  const ensureRecurringInterval = () => {
    if (state.notificationWorker || !isCurrentWorker()) return;
    const worker = setInterval(() => void run(), 30_000);
    state.notificationWorker = worker;
    worker.unref();
  };
  const run = async () => {
    if (running || !isCurrentWorker()) return;
    if (state.notificationInitialTimer) {
      clearTimeout(state.notificationInitialTimer);
      state.notificationInitialTimer = undefined;
    }
    ensureRecurringInterval();
    const canCombinedProbe =
      typeof (db as { emailDelivery?: { findFirst?: unknown } })
        .emailDelivery?.findFirst === "function" &&
      typeof db.$queryRaw === "function";
    const notifyActive = canCombinedProbe && isPgListenerConnected();
    if (notifyActive && Date.now() < (state.notificationNextProbeAt ?? 0)) {
      return;
    }
    running = true;
    state.notificationWorkerRunning = true;
    const tickWakeGeneration = state.notificationWakeGeneration ?? 0;
    state.notificationWakePending = false;
    if (state.notificationFollowUpTimer) {
      clearTimeout(state.notificationFollowUpTimer);
      state.notificationFollowUpTimer = undefined;
    }
    let tickFailed = false;
    let tickCompletedCleanly = false;
    const tickRef: { current?: Promise<void> } = {};
    const tick = (async () => {
      try {
        await recordWorkerTick("notifications", async ({ markFailed }) => {
          try {
            if (notifyActive) {
              const nowMs = Date.now();
              try {
                const probe = await probeNotificationWork(new Date(nowMs));
                if (probe) {
                  let calDue = false;
                  let nextCalWakeMs: number | null = null;
                  if (probe.earliestCalDate) {
                    const prevDay = new Date(
                      Date.parse(`${probe.earliestCalDate}T00:00:00Z`) - 86_400_000,
                    )
                      .toISOString()
                      .slice(0, 10);
                    try {
                      const windowStartMs = parseProgramDateTime(
                        `${prevDay}T18:00`,
                        probe.timeZone,
                      ).getTime();
                      const windowEndMs = parseProgramDateTime(
                        `${probe.earliestCalDate}T12:00`,
                        probe.timeZone,
                      ).getTime();
                      if (nowMs >= windowStartMs && nowMs < windowEndMs) {
                        calDue = nowMs >= nextCalendarReminderAt;
                        nextCalWakeMs = nowMs + SCHOOL_CALENDAR_REMINDER_INTERVAL_MS;
                      } else if (windowStartMs > nowMs) {
                        nextCalWakeMs = windowStartMs;
                      }
                    } catch {
                      calDue = nowMs >= nextCalendarReminderAt;
                    }
                  }

                  let eventDue = false;
                  let nextEventWakeMs: number | null = null;
                  if (probe.emailEnabled) {
                    const nonRecMs = probe.nextNonRecurringDueAt
                      ? probe.nextNonRecurringDueAt.getTime()
                      : null;
                    const recMs = computeNextRecurringReminderWakeMs(
                      nowMs,
                      probe.timeZone,
                      probe.recurringSlots ?? [],
                      Array.isArray(probe.calendarOverrides)
                        ? probe.calendarOverrides
                        : [],
                    );
                    const earliestEventMs =
                      nonRecMs !== null && recMs !== null
                        ? Math.min(nonRecMs, recMs)
                        : (nonRecMs ?? recMs);
                    if (earliestEventMs !== null) {
                      if (earliestEventMs <= nowMs + 1_000) {
                        eventDue = nowMs >= nextEventReminderAt;
                        nextEventWakeMs = nowMs + EVENT_REMINDER_QUEUE_INTERVAL_MS;
                      } else {
                        nextEventWakeMs = earliestEventMs;
                      }
                    }
                  }

                  let accountReqDue = false;
                  let nextAccountReqWakeMs: number | null = null;
                  if (probe.emailEnabled) {
                    const accountWakeMs = computeNextAccountRequirementsWakeMs(
                      nowMs,
                      probe.timeZone,
                    );
                    if (accountWakeMs !== null) {
                      if (accountWakeMs <= nowMs) {
                        accountReqDue = nowMs >= nextAccountRequirementsAt;
                        nextAccountReqWakeMs = accountReqDue
                          ? nowMs + ACCOUNT_REQUIREMENTS_QUEUE_INTERVAL_MS
                          : nextAccountRequirementsAt;
                      } else {
                        nextAccountReqWakeMs = accountWakeMs;
                      }
                    }
                  }

                  let weeklyScheduleDue = false;
                  let nextWeeklyScheduleWakeMs: number | null = null;
                  if (probe.emailEnabled) {
                    const weeklyWakeMs = computeNextWeeklyScheduleWakeMs(
                      nowMs,
                      probe.timeZone,
                    );
                    if (weeklyWakeMs !== null) {
                      if (weeklyWakeMs <= nowMs) {
                        weeklyScheduleDue = nowMs >= nextWeeklyScheduleAt;
                        nextWeeklyScheduleWakeMs = weeklyScheduleDue
                          ? nowMs + WEEKLY_SCHEDULE_QUEUE_INTERVAL_MS
                          : nextWeeklyScheduleAt;
                      } else {
                        nextWeeklyScheduleWakeMs = weeklyWakeMs;
                      }
                    }
                  }

                  const drainDue = probe.drainDue;
                  if (
                    !calDue &&
                    !eventDue &&
                    !accountReqDue &&
                    !weeklyScheduleDue &&
                    !drainDue
                  ) {
                    const candidates = [
                      nowMs + NOTIFY_SAFETY_CAP_MS,
                      probe.nextDrainAt ? probe.nextDrainAt.getTime() : null,
                      nextCalWakeMs,
                      nextEventWakeMs,
                      nextAccountReqWakeMs,
                      nextWeeklyScheduleWakeMs,
                    ].filter((ms): ms is number => typeof ms === "number" && ms > nowMs);
                    const earliest = Math.min(...candidates);
                    const computedNextProbeAt = earliest;
                    const wakeResolution = resolveWorkerWakeAfterTick({
                      tickWakeGeneration,
                      currentWakeGeneration:
                        state.notificationWakeGeneration ?? 0,
                      wakePending: Boolean(state.notificationWakePending),
                      shutdown: Boolean(state.notificationWorkerShutdown),
                      hasWorker: state.notificationWorkerToken === workerToken,
                      tickFailed: false,
                      computedNextAllowedAt: computedNextProbeAt,
                    });
                    if (wakeResolution.applyComputedBackoff && isCurrentWorker()) {
                      state.notificationNextProbeAt =
                        wakeResolution.nextAllowedAt;
                      recordWorkerNextWake(
                        "notifications",
                        state.notificationNextProbeAt,
                      );
                    }
                    return;
                  }

                  if (calDue) {
                    try {
                      await remindUpcomingSchoolCalendar(db);
                      nextCalendarReminderAt =
                        Date.now() + SCHOOL_CALENDAR_REMINDER_INTERVAL_MS;
                    } catch (error) {
                      markFailed(error);
                      console.error(
                        "[school-calendar] Reminder sweep failed; retrying on the next delivery sweep.",
                        safeErrorMeta(error),
                      );
                    }
                  }
                  if (state.notificationWorkerShutdown) return;
                  if (eventDue) {
                    try {
                      await queueEventReminders();
                      nextEventReminderAt = Date.now() + EVENT_REMINDER_QUEUE_INTERVAL_MS;
                    } catch (error) {
                      markFailed(error);
                      console.error(
                        "[email-notifications] Reminder sweep failed; existing mail delivery will continue.",
                        safeErrorMeta(error),
                      );
                    }
                  }
                  if (state.notificationWorkerShutdown) return;
                  if (accountReqDue) {
                    try {
                      await queueAccountRequirementsReminders();
                      nextAccountRequirementsAt =
                        Date.now() + ACCOUNT_REQUIREMENTS_QUEUE_INTERVAL_MS;
                    } catch (error) {
                      markFailed(error);
                      console.error(
                        "[email-notifications] Account requirements reminder sweep failed; existing mail delivery will continue.",
                        safeErrorMeta(error),
                      );
                    }
                  }
                  if (state.notificationWorkerShutdown) return;
                  if (weeklyScheduleDue) {
                    try {
                      await queueWeeklyScheduleReminders();
                      nextWeeklyScheduleAt =
                        Date.now() + WEEKLY_SCHEDULE_QUEUE_INTERVAL_MS;
                    } catch (error) {
                      markFailed(error);
                      console.error(
                        "[email-notifications] Weekly schedule reminder sweep failed; existing mail delivery will continue.",
                        safeErrorMeta(error),
                      );
                    }
                  }
                  if (state.notificationWorkerShutdown) return;
                  if (
                    drainDue ||
                    eventDue ||
                    calDue ||
                    accountReqDue ||
                    weeklyScheduleDue
                  ) {
                    await drainNotificationQueue();
                  }
                  if (isCurrentWorker()) {
                    state.notificationNextProbeAt = 0;
                    recordWorkerNextWake("notifications", null);
                  }
                  return;
                }
              } catch (error) {
                if (isCurrentWorker()) {
                  state.notificationNextProbeAt = 0;
                  recordWorkerNextWake("notifications", null);
                }
                recordWorkerProbeFallback("notifications", error);
              }
            }
            // Fallback / test cadence when PG LISTEN is inactive.
            if (Date.now() >= nextCalendarReminderAt) {
              try {
                await remindUpcomingSchoolCalendar(db);
                nextCalendarReminderAt =
                  Date.now() + SCHOOL_CALENDAR_REMINDER_INTERVAL_MS;
              } catch (error) {
                markFailed(error);
                console.error(
                  "[school-calendar] Reminder sweep failed; retrying on the next delivery sweep.",
                  safeErrorMeta(error),
                );
              }
            }
            if (state.notificationWorkerShutdown) return;
            if (Date.now() >= nextEventReminderAt) {
              try {
                const queued = await queueEventReminders();
                if (queued > 0) {
                  idleDrainStep = 0;
                  state.notificationNextDrainAt = 0;
                }
                nextEventReminderAt = Date.now() + EVENT_REMINDER_QUEUE_INTERVAL_MS;
              } catch (error) {
                // A failed source scan must never stall security or already queued delivery.
                markFailed(error);
                console.error(
                  "[email-notifications] Reminder sweep failed; existing mail delivery will continue.",
                  safeErrorMeta(error),
                );
              }
            }
            if (state.notificationWorkerShutdown) return;
            if (Date.now() >= nextAccountRequirementsAt) {
              try {
                const queued = await queueAccountRequirementsReminders();
                if (queued > 0) {
                  idleDrainStep = 0;
                  state.notificationNextDrainAt = 0;
                }
                nextAccountRequirementsAt =
                  Date.now() + ACCOUNT_REQUIREMENTS_QUEUE_INTERVAL_MS;
              } catch (error) {
                markFailed(error);
                console.error(
                  "[email-notifications] Account requirements reminder sweep failed; existing mail delivery will continue.",
                  safeErrorMeta(error),
                );
              }
            }
            if (state.notificationWorkerShutdown) return;
            if (Date.now() >= nextWeeklyScheduleAt) {
              try {
                const queued = await queueWeeklyScheduleReminders();
                if (queued > 0) {
                  idleDrainStep = 0;
                  state.notificationNextDrainAt = 0;
                }
                nextWeeklyScheduleAt =
                  Date.now() + WEEKLY_SCHEDULE_QUEUE_INTERVAL_MS;
              } catch (error) {
                markFailed(error);
                console.error(
                  "[email-notifications] Weekly schedule reminder sweep failed; existing mail delivery will continue.",
                  safeErrorMeta(error),
                );
              }
            }
            if (state.notificationWorkerShutdown) return;
            if (Date.now() >= (state.notificationNextDrainAt ?? 0)) {
              state.notificationLastDrainIdle = false;
              const drained = await drainNotificationQueue();
              if (drained === 0 && state.notificationLastDrainIdle) {
                const delay =
                  IDLE_DRAIN_STEPS_MS[
                    Math.min(idleDrainStep, IDLE_DRAIN_STEPS_MS.length - 1)
                  ]!;
                const wakeResolution = resolveWorkerWakeAfterTick({
                  tickWakeGeneration,
                  currentWakeGeneration: state.notificationWakeGeneration ?? 0,
                  wakePending: Boolean(state.notificationWakePending),
                  shutdown: Boolean(state.notificationWorkerShutdown),
                  hasWorker: state.notificationWorkerToken === workerToken,
                  tickFailed: false,
                  computedNextAllowedAt: Date.now() + delay,
                });
                if (wakeResolution.applyComputedBackoff && isCurrentWorker()) {
                  idleDrainStep = Math.min(
                    idleDrainStep + 1,
                    IDLE_DRAIN_STEPS_MS.length - 1,
                  );
                  state.notificationNextDrainAt = wakeResolution.nextAllowedAt;
                  recordWorkerNextWake(
                    "notifications",
                    state.notificationNextDrainAt,
                  );
                } else if (isCurrentWorker()) {
                  idleDrainStep = 0;
                  state.notificationNextDrainAt = 0;
                }
              } else if (isCurrentWorker()) {
                idleDrainStep = 0;
                state.notificationNextDrainAt = 0;
                recordWorkerNextWake("notifications", null);
              }
            }
          } catch (error) {
            tickFailed = true;
            idleDrainStep = 0;
            if (isCurrentWorker()) {
              state.notificationNextDrainAt = 0;
              state.notificationNextProbeAt = 0;
              recordWorkerNextWake("notifications", null);
            }
            markFailed(error);
            console.error(
              "[email-notifications] Delivery sweep failed; check database and transport availability.",
              safeErrorMeta(error),
            );
          }
        });
        tickCompletedCleanly = !tickFailed;
      } finally {
        running = false;
        if (state.notificationWorkerActiveTick === tickRef.current) {
          state.notificationWorkerRunning = false;
          state.notificationWorkerActiveTick = undefined;
        }
        if (state.notificationWorkerToken === workerToken) {
          const wakeResolution = resolveWorkerWakeAfterTick({
            tickWakeGeneration,
            currentWakeGeneration: state.notificationWakeGeneration ?? 0,
            wakePending: Boolean(state.notificationWakePending),
            shutdown: Boolean(state.notificationWorkerShutdown),
            hasWorker: true,
            tickFailed: !tickCompletedCleanly,
            computedNextAllowedAt: 0,
          });
          state.notificationWakePending = false;
          if (
            wakeResolution.scheduleFollowUp &&
            !state.notificationFollowUpTimer
          ) {
            state.notificationFollowUpTimer = setTimeout(() => {
              state.notificationFollowUpTimer = undefined;
              void run();
            }, 0);
            state.notificationFollowUpTimer.unref?.();
          }
        }
      }
    })();
    tickRef.current = tick;
    state.notificationWorkerActiveTick = tick;
    await tick;
  };
  state.notificationRunNow = () => void run();
  const initialDelayMs =
    typeof options?.initialDelayMs === "number" &&
    Number.isFinite(options.initialDelayMs) &&
    options.initialDelayMs > 0
      ? options.initialDelayMs
      : 0;
  if (initialDelayMs > 0) {
    const initialTimer = setTimeout(() => {
      if (state.notificationInitialTimer === initialTimer) {
        state.notificationInitialTimer = undefined;
      }
      void run();
    }, initialDelayMs);
    state.notificationInitialTimer = initialTimer;
    initialTimer.unref?.();
  } else {
    ensureRecurringInterval();
    void run();
  }
}

export function stopNotificationWorker(): Promise<void> {
  state.notificationWorkerShutdown = true;
  state.notificationWorkerToken = undefined;
  state.notificationWakePending = false;
  state.notificationRunNow = undefined;
  if (state.notificationInitialTimer) {
    clearTimeout(state.notificationInitialTimer);
    state.notificationInitialTimer = undefined;
  }
  if (state.notificationFollowUpTimer) {
    clearTimeout(state.notificationFollowUpTimer);
    state.notificationFollowUpTimer = undefined;
  }
  recordWorkerStop("notifications");
  if (state.notificationWorker) {
    clearInterval(state.notificationWorker);
    state.notificationWorker = undefined;
  }
  return state.notificationWorkerActiveTick ?? Promise.resolve();
}
