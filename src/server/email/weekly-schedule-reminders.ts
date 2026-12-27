import { createHash } from "node:crypto";
import { notificationLockFor } from "~/lib/notification-categories";
import { db } from "~/server/db";
import {
  PLANNED_ROOM_SCHEDULE_LOCK,
  SESSION_PLANNING_LOCK,
} from "~/server/lock-keys";
import { getProgramTimingSettings } from "~/server/program/timing-settings-reader";
import {
  admitRecoveryGenericDelivery,
  finishRecoveryGenericDelivery,
} from "~/server/recovery/delivery-effects";
import type { DomainDb } from "~/server/transactions";
import {
  baseReminderIdentityGuard,
  runBoundedReminderAdmission,
  type ReminderAdmissionOutcome,
} from "./reminder-admission";
import { upsertReminderDeliveries } from "./reminder-outbox";
import {
  lockSharedReminderAccountPrefix,
  trySharedProtocol,
} from "./reminder-source-locks";
import { reminderAccountWhere } from "./schedule-occurrence-helpers";
import {
  WEEKLY_SCHEDULE_CATEGORY,
  WEEKLY_SCHEDULE_EVENT,
  WEEKLY_SCHEDULE_WINDOW_MS,
  currentWeeklyScheduleWindow,
  isWeeklyScheduleReminderDue,
  parseWeeklyScheduleContext,
  type WeeklyScheduleContext,
  type WeeklyScheduleWindow,
} from "./weekly-schedule-reminder";
import {
  evaluateUserWeeklySchedule,
  evaluateWeeklyScheduleForUser,
  loadSharedWeekContext,
  weeklyScheduleAccountInclude,
  type EvaluatedWeeklySchedule,
} from "./weekly-schedule-evaluator";

export { evaluateWeeklyScheduleForUser, type EvaluatedWeeklySchedule };

const PAGE_SIZE = 100;

const hash = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

/**
 * Deterministic per-week, per-user, per-recipient deduplication key stored in
 * `EmailDelivery.reminderKey @unique`. Guarantees at most one weekly schedule
 * digest per verified recipient each Sunday across workers and retries.
 */
export function weeklyScheduleReminderKey(
  weekStartDate: string,
  userId: string,
  recipient: string,
): string {
  return hash(["weekly_schedule", weekStartDate, userId, recipient]);
}

/**
 * Sweep active opted-in (or lock-required) tutors and tutees every Sunday at
 * 16:00 (within the bounded 60-minute program-local window) and enqueue at most
 * one weekly schedule digest per verified recipient address.
 */
export async function queueWeeklyScheduleReminders(
  client: DomainDb = db,
  now = new Date(),
  options?: { shouldStop?: () => boolean },
): Promise<number> {
  if (options?.shouldStop?.()) return 0;
  const settings = await client.programSettings.findUnique({
    where: { id: "program" },
  });
  if (!settings?.emailNotificationsEnabled) return 0;

  const window = currentWeeklyScheduleWindow(now, settings.timeZone);
  if (!window) return 0;

  if (typeof client.user?.findMany !== "function") return 0;
  if (options?.shouldStop?.()) return 0;

  const shared = await loadSharedWeekContext(
    client,
    window,
    settings.notificationLocks,
    now,
  );

  let cursor: string | undefined;
  let queued = 0;

  do {
    if (options?.shouldStop?.()) break;
    const users = await client.user.findMany({
      where: {
        AND: [
          reminderAccountWhere(settings.notificationLocks),
          {
            OR: [
              { tutorAccessRevoked: false, tutor: { status: "ACTIVE" } },
              { tuteeMember: true },
            ],
          },
        ],
      },
      include: weeklyScheduleAccountInclude,
      orderBy: { id: "asc" },
      take: PAGE_SIZE,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });

    if (!users.length) break;

    const pageDeliveries: Array<{
      userId: string;
      recipient: string;
      category: typeof WEEKLY_SCHEDULE_CATEGORY;
      preferenceTopic: "reminders";
      event: typeof WEEKLY_SCHEDULE_EVENT;
      context: WeeklyScheduleContext;
      reminderKey: string;
      destination: "/schedule#sessions" | "/student?view=schedule#sessions";
      availableAt: Date;
    }> = [];

    for (const user of users) {
      if (options?.shouldStop?.()) break;
      const evaluated = await evaluateUserWeeklySchedule(client, user, shared);
      if (!evaluated) continue;

      const context: WeeklyScheduleContext = {
        kind: "weekly_schedule",
        sendDate: window.sendDate,
        weekStartDate: window.weekStartDate,
        weekEndDate: window.weekEndDate,
        scheduledAt: window.scheduledAt.toISOString(),
        timeZone: window.timeZone,
        roleScope: evaluated.roleScope,
        items: evaluated.items,
        truncatedCount: evaluated.truncatedCount,
        calendarNotices: evaluated.calendarNotices,
        pendingRescheduleCount: evaluated.pendingRescheduleCount,
        fingerprint: evaluated.fingerprint,
      };

      for (const recipient of evaluated.recipients) {
        pageDeliveries.push({
          userId: evaluated.userId,
          recipient,
          category: WEEKLY_SCHEDULE_CATEGORY,
          preferenceTopic: "reminders",
          event: WEEKLY_SCHEDULE_EVENT,
          context,
          reminderKey: weeklyScheduleReminderKey(
            window.weekStartDate,
            evaluated.userId,
            recipient,
          ),
          destination: evaluated.destination,
          availableAt: now,
        });
      }
    }

    if (options?.shouldStop?.()) break;
    if (pageDeliveries.length > 0) {
      const { created } = await upsertReminderDeliveries(client, {
        policy: "weeklySchedule",
        deliveries: pageDeliveries,
        now,
      });
      queued += created;
    }

    cursor = users.length === PAGE_SIZE ? users.at(-1)!.id : undefined;
  } while (cursor);

  return queued;
}

export type WeeklyScheduleAdmissionOutcome = ReminderAdmissionOutcome;

export type AdmittedWeeklyScheduleDelivery = {
  attemptId: string;
  recipient: string;
  createdAt: Date;
  timeZone: string;
  weekStartDate: string;
  weekEndDate: string;
  requiredByProgram: boolean;
  sessionResponseWindowHours: number;
  meetingExcuseCutoffMinutes: number;
  evaluation: EvaluatedWeeklySchedule;
};

/**
 * Revalidate preferences, verified recipient ownership, active participation,
 * bounded Sunday 16:00–17:00 window, and live next-week schedule immediately
 * before SMTP transport under non-blocking canonical shared locks in ReadCommitted.
 */
export async function admitWeeklyScheduleDelivery(
  database: DomainDb,
  id: string,
  leaseUntil: Date,
  priorAttemptId: string | null,
  outcome?: WeeklyScheduleAdmissionOutcome,
  now = new Date(),
): Promise<AdmittedWeeklyScheduleDelivery | null> {
  return runBoundedReminderAdmission(
    database,
    {
      id,
      leaseUntil,
      priorAttemptId,
      savepoint: "weekly_schedule_admission_scope",
      outcome,
    },
    async (tx) => {
      let prepared = false;
      let admittedEvaluation: EvaluatedWeeklySchedule | null = null;
      let admittedMeta: {
        recipient: string;
        createdAt: Date;
        timeZone: string;
        weekStartDate: string;
        weekEndDate: string;
        requiredByProgram: boolean;
        sessionResponseWindowHours: number;
        meetingExcuseCutoffMinutes: number;
      } | null = null;

      const admitted = await admitRecoveryGenericDelivery(
        tx,
        id,
        leaseUntil,
        priorAttemptId,
        {
          ...baseReminderIdentityGuard,
          async withheld(client, row) {
            const isWithheld = await baseReminderIdentityGuard.withheld(
              client,
              row,
            );
            if (isWithheld && outcome) outcome.terminal = true;
            return isWithheld;
          },
          async prepare(client, deliveryId) {
            const row = await client.emailDelivery.findUnique({
              where: { id: deliveryId },
            });
            if (
              row?.status !== "PENDING" ||
              row.attemptStartedAt ||
              row.category !== WEEKLY_SCHEDULE_CATEGORY ||
              row.leaseUntil?.getTime() !== leaseUntil.getTime() ||
              row.attemptId !== priorAttemptId ||
              !row.userId
            ) {
              return;
            }
            // Canonical lock order: program:period -> identity:username-namespace
            // -> email-notifications-setting -> ProgramSettings -> ProgramFeature
            // -> User -> AccountEmail -> SchoolDeparture -> Tutor ->
            // planned-room-schedule -> session-planning -> EmailDelivery.
            await lockSharedReminderAccountPrefix(
              client,
              row.userId,
              "MEETINGS_INTERVIEWS",
            );
            await trySharedProtocol(client, PLANNED_ROOM_SCHEDULE_LOCK);
            await trySharedProtocol(client, SESSION_PLANNING_LOCK);
            prepared = true;
          },
          async eligible(client, row) {
            if (!prepared || !row.userId) {
              if (outcome) outcome.terminal = true;
              return false;
            }
            const context = parseWeeklyScheduleContext(row.context);
            if (
              !context ||
              row.event !== WEEKLY_SCHEDULE_EVENT ||
              row.reminderKey !==
                weeklyScheduleReminderKey(
                  context.weekStartDate,
                  row.userId,
                  row.recipient,
                ) ||
              !isWeeklyScheduleReminderDue(new Date(context.scheduledAt), now)
            ) {
              if (outcome) outcome.terminal = true;
              return false;
            }
            const settings = await client.programSettings.findUnique({
              where: { id: "program" },
            });
            if (
              !settings?.emailNotificationsEnabled ||
              settings.timeZone !== context.timeZone
            ) {
              if (outcome) outcome.terminal = true;
              return false;
            }
            const window: WeeklyScheduleWindow = {
              sendDate: context.sendDate,
              weekStartDate: context.weekStartDate,
              weekEndDate: context.weekEndDate,
              scheduledAt: new Date(context.scheduledAt),
              windowEnd: new Date(
                new Date(context.scheduledAt).getTime() +
                  WEEKLY_SCHEDULE_WINDOW_MS,
              ),
              timeZone: context.timeZone,
            };
            // Read cohorts in read-only mode inside this ReadCommitted transaction
            // while holding the shared session-planning & room-schedule fences,
            // avoiding nested RepeatableRead errors and blocking FOR UPDATE inversions.
            const live = await evaluateWeeklyScheduleForUser(
              client,
              row.userId,
              window,
              settings.notificationLocks,
              { readOnly: true, skipIsolationUpgrade: true },
              now,
            );
            if (!live?.recipients.includes(row.recipient)) {
              if (outcome) outcome.terminal = true;
              return false;
            }
            const timingSettings = await getProgramTimingSettings(client);
            admittedEvaluation = live;
            admittedMeta = {
              recipient: row.recipient,
              createdAt: row.createdAt,
              timeZone: settings.timeZone,
              weekStartDate: context.weekStartDate,
              weekEndDate: context.weekEndDate,
              requiredByProgram: notificationLockFor(
                settings.notificationLocks,
                "reminders",
              ).emailLocked,
              sessionResponseWindowHours:
                timingSettings.sessionResponseWindowHours,
              meetingExcuseCutoffMinutes:
                timingSettings.meetingExcuseCutoffMinutes,
            };
            return true;
          },
        },
        outcome,
      );

      if (
        !admitted ||
        admitted.independent ||
        !admittedEvaluation ||
        !admittedMeta
      ) {
        return null;
      }

      const evaluation: EvaluatedWeeklySchedule = admittedEvaluation;
      const meta: {
        recipient: string;
        createdAt: Date;
        timeZone: string;
        weekStartDate: string;
        weekEndDate: string;
        requiredByProgram: boolean;
        sessionResponseWindowHours: number;
        meetingExcuseCutoffMinutes: number;
      } = admittedMeta;
      return {
        attemptId: admitted.attemptId,
        recipient: meta.recipient,
        createdAt: meta.createdAt,
        timeZone: meta.timeZone,
        weekStartDate: meta.weekStartDate,
        weekEndDate: meta.weekEndDate,
        requiredByProgram: meta.requiredByProgram,
        sessionResponseWindowHours: meta.sessionResponseWindowHours,
        meetingExcuseCutoffMinutes: meta.meetingExcuseCutoffMinutes,
        evaluation,
      };
    },
  );
}

/** Finalize an admitted weekly-schedule delivery attempt after SMTP settles. */
export async function finishWeeklyScheduleDelivery(
  database: DomainDb,
  id: string,
  attemptId: string,
  accepted: boolean,
) {
  return finishRecoveryGenericDelivery(
    database,
    id,
    attemptId,
    accepted,
    baseReminderIdentityGuard,
  );
}
