import { programDateKey } from "~/lib/program-time";
import {
  ACCOUNT_REQUIREMENTS_CATEGORY,
  ACCOUNT_REQUIREMENTS_WINDOW_MS,
  isAccountRequirementsReminderDue,
} from "~/lib/account-requirements-reminder";
import {
  WEEKLY_SCHEDULE_CATEGORY,
  WEEKLY_SCHEDULE_WINDOW_MS,
  isWeeklyScheduleReminderDue,
} from "~/lib/weekly-schedule-reminder";
import { notifyAfterCommit, recordTxNotifications } from "~/server/db-scope";
import type { NotifyEntry } from "~/server/realtime/model-channels";
import {
  hasActiveTransactionScope,
  inTransaction,
  lockEntity,
  type DomainDb,
} from "~/server/transactions";
import {
  emailDeliveryPriorityRank,
  minEligibleSchoolCalendarDate,
} from "./notification-delivery";
import { isEmailDeliveryAvailable } from "./sender";

const batchLimit = 100;
const NOTIFICATION_WORKER_NOTIFY: readonly NotifyEntry[] = [
  { channel: "shbs_workers", payload: "notifications" },
];

const ISO_DATETIME_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const CALENDAR_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const SCHOOL_CALENDAR_EVENTS = new Set([
  "school_calendar_changed",
  "school_calendar_reset",
  "school_calendar_upcoming",
]);

/**
 * Pure mirror of the SQL requeue filter in `resendStuckEmails` for property-based
 * invariant verification: rejects retired `monthly_hours`, recovery-cancelled
 * rows, expired reminders, and past-date / closed-window school calendar notices.
 */
export function isStuckDeliveryEligibleForRequeue(
  candidate: {
    status: string;
    attempts: number;
    category: string;
    event: string;
    userId: string | null;
    attemptStartedAt: Date | null;
    leaseUntil: Date | null;
    context: unknown;
    recoveryCancelled?: boolean;
  },
  env: {
    now: Date;
    timeZone: string;
    securityAvailable: boolean;
    serviceAvailable: boolean;
    programAvailable: boolean;
  },
): boolean {
  if (
    !(
      candidate.status === "FAILED" ||
      (candidate.status === "PENDING" && candidate.attempts > 0)
    )
  ) {
    return false;
  }
  if (candidate.category === "monthly_hours") return false;
  if (candidate.recoveryCancelled) return false;
  if (
    candidate.userId === null &&
    candidate.category !== "request_service" &&
    candidate.category !== "school_hours"
  ) {
    return false;
  }
  if (
    candidate.attemptStartedAt !== null &&
    !["security", "request_service", "school_hours"].includes(
      candidate.category,
    )
  ) {
    return false;
  }
  if (candidate.leaseUntil !== null && candidate.leaseUntil > env.now) {
    return false;
  }
  const channelAvailable =
    candidate.category === "security"
      ? env.securityAvailable
      : candidate.category === "request_service" ||
          candidate.category === "school_hours"
        ? env.serviceAvailable
        : env.programAvailable;
  if (!channelAvailable) return false;

  if (candidate.category === "reminder") {
    if (
      !candidate.context ||
      typeof candidate.context !== "object" ||
      Array.isArray(candidate.context)
    ) {
      return false;
    }
    const record = candidate.context as Record<string, unknown>;
    const startsAtRaw = record.startsAt;
    const leadMinutes = record.leadMinutes;
    if (
      typeof startsAtRaw !== "string" ||
      !ISO_DATETIME_RE.test(startsAtRaw) ||
      (leadMinutes !== 60 && leadMinutes !== 1440)
    ) {
      return false;
    }
    const startsAtMs = Date.parse(startsAtRaw);
    if (!Number.isFinite(startsAtMs) || startsAtMs <= env.now.getTime()) {
      return false;
    }
    const deadlineMs = startsAtMs - leadMinutes * 60_000 + 10 * 60_000;
    if (env.now.getTime() > deadlineMs) return false;
  }

  if (candidate.category === ACCOUNT_REQUIREMENTS_CATEGORY) {
    if (
      !candidate.context ||
      typeof candidate.context !== "object" ||
      Array.isArray(candidate.context)
    ) {
      return false;
    }
    const scheduledAtRaw = (candidate.context as Record<string, unknown>)
      .scheduledAt;
    if (
      typeof scheduledAtRaw !== "string" ||
      !ISO_DATETIME_RE.test(scheduledAtRaw)
    ) {
      return false;
    }
    if (!isAccountRequirementsReminderDue(new Date(scheduledAtRaw), env.now)) {
      return false;
    }
  }

  if (candidate.category === WEEKLY_SCHEDULE_CATEGORY) {
    if (
      !candidate.context ||
      typeof candidate.context !== "object" ||
      Array.isArray(candidate.context)
    ) {
      return false;
    }
    const scheduledAtRaw = (candidate.context as Record<string, unknown>)
      .scheduledAt;
    if (
      typeof scheduledAtRaw !== "string" ||
      !ISO_DATETIME_RE.test(scheduledAtRaw)
    ) {
      return false;
    }
    if (!isWeeklyScheduleReminderDue(new Date(scheduledAtRaw), env.now)) {
      return false;
    }
  }

  if (SCHOOL_CALENDAR_EVENTS.has(candidate.event)) {
    if (
      !candidate.context ||
      typeof candidate.context !== "object" ||
      Array.isArray(candidate.context)
    ) {
      return false;
    }
    const schoolDate = (candidate.context as Record<string, unknown>)
      .schoolDate;
    if (typeof schoolDate !== "string" || !CALENDAR_DATE_RE.test(schoolDate)) {
      return false;
    }
    const minDate =
      candidate.event === "school_calendar_upcoming"
        ? minEligibleSchoolCalendarDate(env.now, env.timeZone)
        : programDateKey(env.now, env.timeZone);
    if (schoolDate < minDate) return false;
  }

  return true;
}

/** Pure comparator matching `resendStuckEmails` SQL priority + FIFO ordering. */
export function compareStuckDeliveryOrder(
  a: { category: string; createdAt: Date; id: string },
  b: { category: string; createdAt: Date; id: string },
): number {
  const rankDiff =
    emailDeliveryPriorityRank(a.category) -
    emailDeliveryPriorityRank(b.category);
  if (rankDiff !== 0) return rankDiff;
  const timeDiff = a.createdAt.getTime() - b.createdAt.getTime();
  if (timeDiff !== 0) return timeDiff;
  return a.id.localeCompare(b.id);
}

/** Requeue existing evidence; the normal worker owns transport, preferences and recipient checks.
 * Sharing the settings lock makes disabling optional mail authoritative across concurrent requests.
 * Row locks coordinate with worker leases; resetting attempts makes already-requeued rows ineligible. */
export async function resendStuckEmails(
  database: DomainDb,
  actor: { id: string; name?: string | null },
) {
  let shouldNotify = false;
  let notifyBuffered = false;
  const result = await inTransaction(database, async (tx) => {
    shouldNotify = false;
    notifyBuffered = false;
    await lockEntity(tx, "email-notifications-setting");
    const settings = await tx.programSettings.findUnique({
      where: { id: "program" },
      select: { emailNotificationsEnabled: true, timeZone: true },
    });
    const now = new Date();
    const timeZone = settings?.timeZone ?? "Asia/Shanghai";
    const todayLocal = programDateKey(now, timeZone);
    const minUpcomingCalDate = minEligibleSchoolCalendarDate(now, timeZone);
    // Missing production configuration cannot be repaired by resetting retry evidence. A failed
    // cached SMTP check, however, must not prevent a deliberate retry after operators repair SMTP.
    const securityAvailable = isEmailDeliveryAvailable("SECURITY");
    const programAvailable =
      !!settings?.emailNotificationsEnabled &&
      isEmailDeliveryAvailable("PROGRAM");
    const serviceAvailable = isEmailDeliveryAvailable("PROGRAM");
    // Materialize the bounded candidates before changing eligibility. Otherwise
    // PostgreSQL may reevaluate an IN subquery as rows are reset and exceed 100.
    // Prioritize security/service/reminder rows ahead of bulk info traffic, and
    // exclude retired monthly_hours, recovery-cancelled effects, expired reminders,
    // and past-date / closed-window school calendar notices so `{ queued }` is accurate.
    const rows = await tx.$queryRaw<{ id: string }[]>`
      WITH candidates AS MATERIALIZED (
        SELECT id FROM "EmailDelivery"
        WHERE (status = 'FAILED' OR (status = 'PENDING' AND attempts > 0))
          AND category <> 'monthly_hours'
          AND ("userId" IS NOT NULL OR category IN ('request_service', 'school_hours'))
          AND ("attemptStartedAt" IS NULL OR category IN ('security', 'request_service', 'school_hours'))
          AND ("leaseUntil" IS NULL OR "leaseUntil" <= NOW())
          AND ((category = 'security' AND ${securityAvailable})
            OR (category IN ('request_service', 'school_hours') AND ${serviceAvailable})
            OR (category NOT IN ('security', 'request_service', 'school_hours') AND ${programAvailable}))
          AND NOT EXISTS (
            SELECT 1 FROM "RecoveryDeliveryEffect" e
            JOIN "RecoveryDeliveryCancellation" c ON c."effectId" = e.id
            WHERE e."deliveryId" = "EmailDelivery".id
          )
          AND (
            category <> 'reminder'
            OR CASE
              WHEN jsonb_typeof(context) = 'object'
                AND jsonb_typeof(context->'leadMinutes') = 'number'
                AND (context->>'startsAt') ~ '^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]([.][0-9]+)?(Z|[+-][0-9]{2}:[0-9]{2})$'
                AND (context->>'leadMinutes') IN ('60', '1440')
              THEN (context->>'startsAt')::timestamptz > ${now}
                AND ${now} <= (context->>'startsAt')::timestamptz
                  - ((context->>'leadMinutes')::int * INTERVAL '1 minute')
                  + INTERVAL '10 minutes'
              ELSE false
            END
          )
          AND (
            category <> 'account_requirements'
            OR CASE
              WHEN jsonb_typeof(context) = 'object'
                AND (context->>'scheduledAt') ~ '^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]([.][0-9]+)?(Z|[+-][0-9]{2}:[0-9]{2})$'
              THEN ${now} >= (context->>'scheduledAt')::timestamptz
                AND ${now} < (context->>'scheduledAt')::timestamptz
                  + (${ACCOUNT_REQUIREMENTS_WINDOW_MS / 60_000}::int * INTERVAL '1 minute')
              ELSE false
            END
          )
          AND (
            category <> 'weekly_schedule'
            OR CASE
              WHEN jsonb_typeof(context) = 'object'
                AND (context->>'scheduledAt') ~ '^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]([.][0-9]+)?(Z|[+-][0-9]{2}:[0-9]{2})$'
              THEN ${now} >= (context->>'scheduledAt')::timestamptz
                AND ${now} < (context->>'scheduledAt')::timestamptz
                  + (${WEEKLY_SCHEDULE_WINDOW_MS / 60_000}::int * INTERVAL '1 minute')
              ELSE false
            END
          )
          AND (
            event NOT IN ('school_calendar_changed', 'school_calendar_reset', 'school_calendar_upcoming')
            OR (
              jsonb_typeof(context) = 'object'
              AND (context->>'schoolDate') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
              AND (
                (event = 'school_calendar_upcoming' AND (context->>'schoolDate') >= ${minUpcomingCalDate})
                OR (event <> 'school_calendar_upcoming' AND (context->>'schoolDate') >= ${todayLocal})
              )
            )
          )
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
        LIMIT ${batchLimit}
        FOR UPDATE SKIP LOCKED
      )
      UPDATE "EmailDelivery" delivery
      SET status = 'PENDING', attempts = 0, "availableAt" = NOW(),
          "leaseUntil" = NULL, "completedAt" = NULL, "lastError" = NULL,
          "attemptId" = NULL, "attemptStartedAt" = NULL
      FROM candidates WHERE delivery.id = candidates.id
      RETURNING delivery.id
    `;
    const queued = rows.length;
    if (queued > 0) {
      shouldNotify = true;
      notifyBuffered = recordTxNotifications(
        NOTIFICATION_WORKER_NOTIFY,
        database,
      );
    }
    // Aggregate-only audit evidence commits atomically with the queue change; no recipients,
    // destinations, message contents or provider errors are copied into staff-visible logs.
    await tx.auditLog.create({
      data: {
        userId: actor.id,
        userName: actor.name,
        operation: "program.resendStuckEmails",
        action: "Queued stuck email deliveries for retry",
        entity: "EmailDelivery",
        details: { queued, batchLimit },
      },
    });
    return { queued };
  });
  if (
    shouldNotify &&
    !notifyBuffered &&
    "$transaction" in database &&
    !hasActiveTransactionScope()
  ) {
    notifyAfterCommit(database, NOTIFICATION_WORKER_NOTIFY);
  }
  return result;
}
