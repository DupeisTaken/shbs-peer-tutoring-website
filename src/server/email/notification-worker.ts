import { parseProgramDateTime, programDateKey } from "~/lib/program-time";
import {
  createSchoolCalendarSnapshot,
  nextCalendarDate,
  type SchoolCalendarOverride,
} from "~/lib/school-calendar";
import { db } from "~/server/db";
import {
  recordWorkerNextWake,
  recordWorkerProbeFallback,
  recordWorkerStart,
  recordWorkerStop,
  recordWorkerTick,
} from "~/server/observability/worker-monitor";
import { resolveWorkerWakeAfterTick } from "~/server/program/scheduled-refresh-worker";
import { isPgListenerConnected } from "~/server/realtime/notify-bus";
import { safeErrorMeta } from "~/server/transactions";
import { remindUpcomingSchoolCalendar } from "../school-calendar-notifications";
import { computeNextAccountRequirementsWakeMs } from "./account-requirements-reminder";
import { queueAccountRequirementsReminders } from "./account-requirements-reminders";
import {
  drainNotificationQueue,
  notificationWorkerState,
} from "./delivery-handlers";
import { queueEventReminders } from "./event-reminders";
import { isEmailDeliveryAvailable } from "./sender";
import { computeNextWeeklyScheduleWakeMs } from "./weekly-schedule-reminder";
import { queueWeeklyScheduleReminders } from "./weekly-schedule-reminders";

const state = notificationWorkerState;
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
          startMs = parseProgramDateTime(
            `${dateKey}T${hh}:${mm}`,
            timeZone,
          ).getTime();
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

export async function probeNotificationWork(now: Date) {
  const securityAvailable = isEmailDeliveryAvailable("SECURITY");
  const programAvailable = isEmailDeliveryAvailable("PROGRAM");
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
      (
        (
          SELECT 1 FROM "EmailDelivery" d
          WHERE d.status = 'PENDING'
            AND d."availableAt" <= ${now}
            AND (d."leaseUntil" IS NULL OR d."leaseUntil" <= ${now})
            AND ((d.category = 'security' AND ${securityAvailable})
              OR (d.category <> 'security' AND ${programAvailable}))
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
        OR (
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
      ) AS "drainDue",
      LEAST(
        (
          SELECT MIN("availableAt") FROM "EmailDelivery"
          WHERE status IN ('PENDING', 'SENDING')
            AND "availableAt" > ${now}
            AND ((category = 'security' AND ${securityAvailable})
              OR (category <> 'security' AND ${programAvailable}))
        ),
        (
          SELECT MIN("leaseUntil") FROM "EmailDelivery"
          WHERE status IN ('PENDING', 'SENDING')
            AND "leaseUntil" > ${now}
            AND (
              (category = 'security' AND ${securityAvailable})
              OR (category <> 'security' AND ${programAvailable})
              OR (
                "attemptStartedAt" IS NOT NULL
                AND category NOT IN ('security', 'request_service', 'monthly_hours', 'school_hours')
              )
            )
        )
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
      typeof (db as { emailDelivery?: { findFirst?: unknown } }).emailDelivery
        ?.findFirst === "function" && typeof db.$queryRaw === "function";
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
            const shouldStop = () =>
              Boolean(state.notificationWorkerShutdown) || !isCurrentWorker();
            if (notifyActive) {
              const nowMs = Date.now();
              let probe: Awaited<ReturnType<typeof probeNotificationWork>> =
                null;
              let probeFailed = false;
              try {
                probe = await probeNotificationWork(new Date(nowMs));
              } catch (error) {
                probeFailed = true;
                if (isCurrentWorker()) {
                  state.notificationNextProbeAt = 0;
                  recordWorkerNextWake("notifications", null);
                }
                recordWorkerProbeFallback("notifications", error);
              }
              if (!probeFailed && probe) {
                let calDue = false;
                let nextCalWakeMs: number | null = null;
                if (probe.earliestCalDate) {
                  const prevDay = new Date(
                    Date.parse(`${probe.earliestCalDate}T00:00:00Z`) -
                      86_400_000,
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
                      nextCalWakeMs =
                        nowMs + SCHOOL_CALENDAR_REMINDER_INTERVAL_MS;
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
                      nextEventWakeMs =
                        nowMs + EVENT_REMINDER_QUEUE_INTERVAL_MS;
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
                  ].filter(
                    (ms): ms is number =>
                      typeof ms === "number" && ms > nowMs,
                  );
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
                  if (
                    wakeResolution.applyComputedBackoff &&
                    isCurrentWorker()
                  ) {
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
                    tickFailed = true;
                    markFailed(error);
                    console.error(
                      "[school-calendar] Reminder sweep failed; retrying on the next delivery sweep.",
                      safeErrorMeta(error),
                    );
                  }
                }
                if (shouldStop()) return;
                if (eventDue) {
                  try {
                    await queueEventReminders(db, undefined, { shouldStop });
                    nextEventReminderAt =
                      Date.now() + EVENT_REMINDER_QUEUE_INTERVAL_MS;
                  } catch (error) {
                    tickFailed = true;
                    markFailed(error);
                    console.error(
                      "[email-notifications] Reminder sweep failed; existing mail delivery will continue.",
                      safeErrorMeta(error),
                    );
                  }
                }
                if (shouldStop()) return;
                if (accountReqDue) {
                  try {
                    await queueAccountRequirementsReminders(db, undefined, {
                      shouldStop,
                    });
                    nextAccountRequirementsAt =
                      Date.now() + ACCOUNT_REQUIREMENTS_QUEUE_INTERVAL_MS;
                  } catch (error) {
                    tickFailed = true;
                    markFailed(error);
                    console.error(
                      "[email-notifications] Account requirements reminder sweep failed; existing mail delivery will continue.",
                      safeErrorMeta(error),
                    );
                  }
                }
                if (shouldStop()) return;
                if (weeklyScheduleDue) {
                  try {
                    await queueWeeklyScheduleReminders(db, undefined, {
                      shouldStop,
                    });
                    nextWeeklyScheduleAt =
                      Date.now() + WEEKLY_SCHEDULE_QUEUE_INTERVAL_MS;
                  } catch (error) {
                    tickFailed = true;
                    markFailed(error);
                    console.error(
                      "[email-notifications] Weekly schedule reminder sweep failed; existing mail delivery will continue.",
                      safeErrorMeta(error),
                    );
                  }
                }
                if (shouldStop()) return;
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
            }
            // Fallback / test cadence when PG LISTEN is inactive.
            if (Date.now() >= nextCalendarReminderAt) {
              try {
                await remindUpcomingSchoolCalendar(db);
                nextCalendarReminderAt =
                  Date.now() + SCHOOL_CALENDAR_REMINDER_INTERVAL_MS;
              } catch (error) {
                tickFailed = true;
                markFailed(error);
                console.error(
                  "[school-calendar] Reminder sweep failed; retrying on the next delivery sweep.",
                  safeErrorMeta(error),
                );
              }
            }
            if (shouldStop()) return;
            if (Date.now() >= nextEventReminderAt) {
              try {
                const queued = await queueEventReminders(db, undefined, {
                  shouldStop,
                });
                if (queued > 0) {
                  idleDrainStep = 0;
                  state.notificationNextDrainAt = 0;
                }
                nextEventReminderAt =
                  Date.now() + EVENT_REMINDER_QUEUE_INTERVAL_MS;
              } catch (error) {
                // A failed source scan must never stall security or already queued delivery.
                tickFailed = true;
                markFailed(error);
                console.error(
                  "[email-notifications] Reminder sweep failed; existing mail delivery will continue.",
                  safeErrorMeta(error),
                );
              }
            }
            if (shouldStop()) return;
            if (Date.now() >= nextAccountRequirementsAt) {
              try {
                const queued = await queueAccountRequirementsReminders(
                  db,
                  undefined,
                  { shouldStop },
                );
                if (queued > 0) {
                  idleDrainStep = 0;
                  state.notificationNextDrainAt = 0;
                }
                nextAccountRequirementsAt =
                  Date.now() + ACCOUNT_REQUIREMENTS_QUEUE_INTERVAL_MS;
              } catch (error) {
                tickFailed = true;
                markFailed(error);
                console.error(
                  "[email-notifications] Account requirements reminder sweep failed; existing mail delivery will continue.",
                  safeErrorMeta(error),
                );
              }
            }
            if (shouldStop()) return;
            if (Date.now() >= nextWeeklyScheduleAt) {
              try {
                const queued = await queueWeeklyScheduleReminders(
                  db,
                  undefined,
                  { shouldStop },
                );
                if (queued > 0) {
                  idleDrainStep = 0;
                  state.notificationNextDrainAt = 0;
                }
                nextWeeklyScheduleAt =
                  Date.now() + WEEKLY_SCHEDULE_QUEUE_INTERVAL_MS;
              } catch (error) {
                tickFailed = true;
                markFailed(error);
                console.error(
                  "[email-notifications] Weekly schedule reminder sweep failed; existing mail delivery will continue.",
                  safeErrorMeta(error),
                );
              }
            }
            if (shouldStop()) return;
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
                  tickFailed,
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
