import { db } from "~/server/db";
import { isPgListenerConnected } from "~/server/realtime/notify-bus";
import {
  recordWorkerNextWake,
  recordWorkerProbeFallback,
  recordWorkerStart,
  recordWorkerStop,
  recordWorkerTick,
} from "~/server/observability/worker-monitor";
import { parseProgramDateTime, programDateKey } from "~/lib/program-time";
import { nextCalendarDate } from "~/lib/school-calendar";
import { safeErrorMeta } from "~/server/transactions";
import { normalizeEmailLocale } from "~/lib/email-locale";
import { verifiedRecipientEmailLocale } from "./recipient-locale";
import {
  admitIdentityNotice,
  admitReminderNotice,
  finishIdentityNotice,
} from "./identity-notice-admission";
import { deferUntilCommit } from "~/server/db-scope";
import { emailSender, isEmailDeliveryAvailable } from "./sender";
import { emailUrl, notificationDestination } from "./urls";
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
  eligibleReviewRecipient,
  isTutorInterviewEvent,
  notificationEmailDetail,
} from "./notification-policy";
import { queueEventReminders, validateEventReminder } from "./event-reminders";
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
  // Cheap read-only idle guard: skip the two unconditional UPDATE sweeps and
  // FOR UPDATE SKIP LOCKED lease query whenever no pending or in-flight mail exists.
  if (typeof db.emailDelivery.findFirst === "function") {
    const hasPending = await db.emailDelivery.findFirst({
      where: { status: { in: ["PENDING", "SENDING"] } },
      select: { id: true },
    });
    if (!hasPending) {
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
  if (
    !isEmailDeliveryAvailable("SECURITY") &&
    !isEmailDeliveryAvailable("PROGRAM")
  )
    return 0;
  // Freeze the candidate set before updating leases so eligibility changes do
  // not expand a bounded sweep; row locks still give concurrent workers disjoint rows.
  const rows = await db.$queryRaw<
    { id: string; leaseUntil: Date; attemptId: string | null }[]
  >`
    WITH candidates AS MATERIALIZED (SELECT id FROM "EmailDelivery" WHERE (status = 'PENDING'
      OR (status = 'SENDING' AND category IN ('request_service', 'monthly_hours', 'school_hours'))) AND "availableAt" <= NOW()
      AND NOT EXISTS(SELECT 1 FROM "RecoveryDeliveryEffect" e JOIN "RecoveryDeliveryCancellation" c ON c."effectId"=e.id WHERE e."deliveryId"="EmailDelivery".id)
      AND ("leaseUntil" IS NULL OR "leaseUntil" < NOW()) ORDER BY "createdAt" LIMIT ${limit} FOR UPDATE SKIP LOCKED)
    UPDATE "EmailDelivery" delivery SET "leaseUntil" = NOW() + INTERVAL '5 minutes'
    FROM candidates WHERE delivery.id = candidates.id
    RETURNING delivery.id, delivery."leaseUntil", delivery."attemptId"`;
  let nextIndex = 0;
  let processed = 0;
  let completionError: Error | null = null;
  try {
    for (const [index, { id, leaseUntil, attemptId }] of rows.entries()) {
      if (
        state.notificationWorkerShutdown ||
        (deadline !== undefined && performance.now() >= deadline)
      ) {
        break;
      }
      nextIndex = index + 1;
      try {
        const row = await db.emailDelivery.findUniqueOrThrow({
          where: { id },
          include: {
            user: { include: { emails: true, notificationPreferences: true } },
          },
        });
        if (!["PENDING", "SENDING"].includes(row.status)) continue;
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
          continue;
        }
        const current = await db.programSettings.findUnique({
          where: { id: "program" },
        });
        if (row.category === schoolHoursCategory) {
          const admitted = await admitSchoolHoursDelivery(
            db,
            id,
            leaseUntil,
            attemptId,
          );
          if (!admitted?.row.attemptId) continue;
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
          continue;
        }
        if (row.category === monthlyHoursCategory) {
          // Monthly overview emails have been retired; admitMonthlyHoursDelivery marks
          // any leftover historical rows SKIPPED (WORKFLOW_REPLACED) without sending.
          await admitMonthlyHoursDelivery(db, id, leaseUntil, attemptId);
          processed++;
          continue;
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
          if (!admitted?.row.attemptId) continue;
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
          continue;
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
          if (
            !user ||
            user.mergedIntoId ||
            user.recoveryVoidedAt ||
            (!essential && !current?.emailNotificationsEnabled) ||
            !preference ||
            (review && !eligibleReviewRecipient(user, row.event)) ||
            (reminder && !(await validateEventReminder(db, row))) ||
            (user.tutorAccessRevoked && isTutorInterviewEvent(row.event)) ||
            // Generic historical mail retains its safe home-link fallback. Newly
            // detailed staff facts must not follow an account after staff access ends.
            (!essential &&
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
            continue;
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
            transportAttempt = reminder
              ? await admitReminderNotice(db, id, leaseUntil, attemptId, row)
              : await admitIdentityNotice(db, id, leaseUntil, attemptId);
            if (!transportAttempt) continue;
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
            continue;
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
          completionError ??= rowError;
          continue;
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
    }
  } finally {
    if (nextIndex < rows.length) {
      // Release only the exact unprocessed leases this batch acquired.
      await db.emailDelivery
        .updateMany({
          where: {
            status: { in: ["PENDING", "SENDING"] },
            OR: rows.slice(nextIndex).map((row) => ({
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
  if (completionError) throw completionError;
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
  notificationWorkerShutdown?: boolean;
  notificationWorkerActiveTick?: Promise<void>;
  notificationNextDrainAt?: number;
  notificationNextProbeAt?: number;
  notificationLastDrainIdle?: boolean;
  notificationRunNow?: () => void;
};
const SCHOOL_CALENDAR_REMINDER_INTERVAL_MS = 5 * 60_000;
const EVENT_REMINDER_QUEUE_INTERVAL_MS = 2 * 60_000;
const IDLE_DRAIN_STEPS_MS = [30_000, 60_000, 120_000] as const;
const NOTIFY_SAFETY_CAP_MS = 60 * 60_000;

function computeNextRecurringReminderWakeMs(
  nowMs: number,
  timeZone: string,
  slots: readonly number[],
): number | null {
  if (!slots.length) return null;
  let earliest: number | null = null;
  let dateKey = programDateKey(new Date(nowMs), timeZone);
  // Scan 8 local days so every weekday (including +24h lead) is covered.
  for (let offset = 0; offset < 8; offset++) {
    const isoWd = new Date(`${dateKey}T00:00:00Z`).getUTCDay() || 7;
    for (const packed of slots) {
      const wd = Math.floor(packed / 1440);
      const startMin = packed % 1440;
      if (wd !== isoWd) continue;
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
    }[]
  >`
    WITH settings AS (
      SELECT
        COALESCE("timeZone", 'Asia/Shanghai') AS tz,
        COALESCE("emailNotificationsEnabled", false) AS enabled
      FROM "ProgramSettings"
      WHERE id = 'program'
    ),
    today_local AS (
      SELECT to_char((${now}::timestamptz AT TIME ZONE COALESCE((SELECT tz FROM settings), 'Asia/Shanghai'))::date, 'YYYY-MM-DD') AS key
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
            AND (d."leaseUntil" IS NULL OR d."leaseUntil" < ${now})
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
        WHERE active = true AND date >= (SELECT key FROM today_local)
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
      ) AS "recurringSlots"`;
  return probe ?? null;
}

/** Clear adaptive idle drain backoff on this instance after queueing new mail or PG NOTIFY. */
export function wakeNotificationWorker(options?: { immediate?: boolean }) {
  state.notificationNextDrainAt = 0;
  state.notificationNextProbeAt = 0;
  recordWorkerNextWake("notifications", Date.now());
  if (
    options?.immediate &&
    state.notificationWorker &&
    !state.notificationWorkerShutdown
  ) {
    state.notificationRunNow?.();
  }
}

export function startNotificationWorker() {
  if (state.notificationWorker) return;
  state.notificationWorkerShutdown = false;
  state.notificationNextDrainAt = 0;
  state.notificationNextProbeAt = 0;
  state.notificationLastDrainIdle = false;
  recordWorkerStart("notifications", 30_000);
  let running = false;
  let nextCalendarReminderAt = 0;
  let nextEventReminderAt = 0;
  let idleDrainStep = 0;
  const run = async () => {
    if (running || state.notificationWorkerShutdown) return;
    const canCombinedProbe =
      typeof (db as { emailDelivery?: { findFirst?: unknown } })
        .emailDelivery?.findFirst === "function" &&
      typeof db.$queryRaw === "function";
    const notifyActive = canCombinedProbe && isPgListenerConnected();
    if (notifyActive && Date.now() < (state.notificationNextProbeAt ?? 0)) {
      return;
    }
    running = true;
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

                  const drainDue = probe.drainDue;
                  if (!calDue && !eventDue && !drainDue) {
                    const candidates = [
                      nowMs + NOTIFY_SAFETY_CAP_MS,
                      probe.nextDrainAt ? probe.nextDrainAt.getTime() : null,
                      nextCalWakeMs,
                      nextEventWakeMs,
                    ].filter((ms): ms is number => typeof ms === "number" && ms > nowMs);
                    const earliest = Math.min(...candidates);
                    state.notificationNextProbeAt = Math.max(nowMs + 30_000, earliest);
                    recordWorkerNextWake(
                      "notifications",
                      state.notificationNextProbeAt,
                    );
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
                  if (drainDue || eventDue || calDue) {
                    await drainNotificationQueue();
                  }
                  state.notificationNextProbeAt = 0;
                  recordWorkerNextWake("notifications", null);
                  return;
                }
              } catch (error) {
                state.notificationNextProbeAt = 0;
                recordWorkerNextWake("notifications", null);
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
            if (Date.now() >= (state.notificationNextDrainAt ?? 0)) {
              state.notificationLastDrainIdle = false;
              const drained = await drainNotificationQueue();
              if (drained === 0 && state.notificationLastDrainIdle) {
                const delay =
                  IDLE_DRAIN_STEPS_MS[
                    Math.min(idleDrainStep, IDLE_DRAIN_STEPS_MS.length - 1)
                  ]!;
                idleDrainStep = Math.min(
                  idleDrainStep + 1,
                  IDLE_DRAIN_STEPS_MS.length - 1,
                );
                state.notificationNextDrainAt = Date.now() + delay;
                recordWorkerNextWake(
                  "notifications",
                  state.notificationNextDrainAt,
                );
              } else {
                idleDrainStep = 0;
                state.notificationNextDrainAt = 0;
                recordWorkerNextWake("notifications", null);
              }
            }
          } catch (error) {
            idleDrainStep = 0;
            state.notificationNextDrainAt = 0;
            state.notificationNextProbeAt = 0;
            recordWorkerNextWake("notifications", null);
            markFailed(error);
            console.error(
              "[email-notifications] Delivery sweep failed; check database and transport availability.",
              safeErrorMeta(error),
            );
          }
        });
      } finally {
        running = false;
        state.notificationWorkerActiveTick = undefined;
      }
    })();
    state.notificationWorkerActiveTick = tick;
    await tick;
  };
  state.notificationRunNow = () => void run();
  state.notificationWorker = setInterval(() => void run(), 30_000);
  state.notificationWorker.unref();
  void run();
}

export function stopNotificationWorker(): Promise<void> {
  state.notificationWorkerShutdown = true;
  state.notificationRunNow = undefined;
  recordWorkerStop("notifications");
  if (state.notificationWorker) {
    clearInterval(state.notificationWorker);
    state.notificationWorker = undefined;
  }
  return state.notificationWorkerActiveTick ?? Promise.resolve();
}
