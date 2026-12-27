import {
  parseProgramDateTime,
  programDateKey,
  programDateTimeInput,
} from "~/lib/program-time";
import { db } from "~/server/db";
import { supersededPairingIds } from "~/server/participant-execution";
import type { SessionRefreshSchedule } from "~/server/session-planning/refresh-boundary";
import type { DomainDb } from "~/server/transactions";
import {
  REMINDER_LATE_MS,
  REMINDER_LEADS,
  eventForReminderKind,
  eventReminderAccountInclude,
  eventReminderContextSchema,
  eventReminderSource,
  formatReminderDetail,
  interviewReminderDestination,
  loadRefreshSchedules,
  reminderIsDue,
  reminderKey,
  resolveReminderOccurrence,
  resolveSchoolDay,
  type EventReminderContext,
  type EventReminderKind,
  type PreloadedReminderCohort,
  type ResolvedReminderRecipient,
} from "./event-reminder-occurrences";
import { upsertReminderDeliveries } from "./reminder-outbox";
import {
  eligibleReminderAddresses,
  reminderAccountWhere,
} from "./schedule-occurrence-helpers";

export {
  REMINDER_LATE_MS,
  REMINDER_LEADS,
  eventReminderSource,
  interviewReminderDestination,
  reminderIsDue,
  reminderKey,
};

const PAGE_SIZE = 100;

async function enqueueOccurrence(
  client: DomainDb,
  kind: EventReminderKind,
  sourceId: string,
  startsAt: Date,
  timeZone: string,
  now: Date,
  locks?: unknown,
  refreshSchedules?: ReadonlyMap<string, SessionRefreshSchedule>,
  shouldStop?: () => boolean,
) {
  if (shouldStop?.()) return 0;
  const due = REMINDER_LEADS.filter((lead) =>
    reminderIsDue(startsAt, lead, now),
  );
  if (!due.length) return 0;
  const current = await resolveReminderOccurrence(
    client,
    kind,
    sourceId,
    startsAt,
    timeZone,
    true,
    undefined,
    now,
    refreshSchedules,
  );
  if (!current) return 0;
  let cursor: string | undefined;
  let queued = 0;
  do {
    if (shouldStop?.()) break;
    const users = await client.user.findMany({
      where: { AND: [reminderAccountWhere(locks), current.userWhere] },
      include: eventReminderAccountInclude,
      orderBy: { id: "asc" },
      take: PAGE_SIZE,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });
    const pageDeliveries: Array<{
      userId: string;
      recipient: string;
      category: string;
      preferenceTopic: string;
      event: string;
      context: EventReminderContext;
      reminderKey: string;
      destination: ResolvedReminderRecipient["destination"];
      availableAt: Date;
    }> = [];
    for (const user of users) {
      if (shouldStop?.()) break;
      const recipients = eligibleReminderAddresses(user, locks);
      if (!recipients.length) continue;
      const resolved = await current.resolveRecipient(client, user);
      if (!resolved) continue;
      for (const leadMinutes of due) {
        const context: EventReminderContext = {
          kind,
          sourceId,
          startsAt: startsAt.toISOString(),
          timeZone,
          leadMinutes,
          fingerprint: resolved.fingerprint,
          ...(current.recurrence ? { recurrence: current.recurrence } : {}),
          emailDetail: formatReminderDetail(kind, resolved.label, leadMinutes),
        };
        for (const recipient of recipients) {
          pageDeliveries.push({
            userId: user.id,
            recipient,
            category: "reminder",
            preferenceTopic: "reminders",
            event: eventForReminderKind(kind),
            context,
            reminderKey: reminderKey(context, user.id, recipient),
            destination: resolved.destination,
            availableAt: now,
          });
        }
      }
    }
    if (shouldStop?.()) break;
    const { created, refreshed } = await upsertReminderDeliveries(client, {
      policy: "event",
      deliveries: pageDeliveries,
      now,
    });
    queued += created + refreshed;
    cursor = users.length === PAGE_SIZE ? users.at(-1)!.id : undefined;
  } while (cursor);
  return queued;
}

/** Cursor pages are consumed serially. Date windows bound the scan to currently
 * due thresholds; there is no fixed first-page limit that starves later records. */
export async function queueEventReminders(
  client: DomainDb = db,
  now = new Date(),
  options?: { shouldStop?: () => boolean },
) {
  const shouldStop = options?.shouldStop;
  if (shouldStop?.()) return 0;
  const windows = REMINDER_LEADS.map((lead) => ({
    gte: new Date(now.getTime() + lead * 60_000 - REMINDER_LATE_MS),
    lte: new Date(now.getTime() + lead * 60_000),
  }));
  // Single-SQL fast-exit probe when idle: avoids 6-11 separate source/calendar/pairing
  // queries whenever email notifications are disabled or no non-recurring OR recurring
  // occurrence actually touches either due window (including DST & SchoolCalendarDay overrides).
  if (typeof (client as { $queryRaw?: unknown }).$queryRaw === "function") {
    const w0 = windows[0]!;
    const w1 = windows[1]!;
    const [probe] = await client.$queryRaw<
      {
        enabled: boolean;
        hasDueNonRecurring: boolean;
        hasDueRecurring: boolean;
      }[]
    >`
      WITH settings AS (
        SELECT
          COALESCE("emailNotificationsEnabled", false) AS enabled,
          COALESCE("timeZone", 'Asia/Shanghai') AS tz
        FROM "ProgramSettings"
        WHERE id = 'program'
      ),
      win_bounds AS (
        SELECT
          (w.gte AT TIME ZONE COALESCE((SELECT tz FROM settings), 'Asia/Shanghai')) AS lgte,
          (w.lte AT TIME ZONE COALESCE((SELECT tz FROM settings), 'Asia/Shanghai')) AS llte
        FROM (VALUES (${w0.gte}::timestamptz, ${w0.lte}::timestamptz), (${w1.gte}::timestamptz, ${w1.lte}::timestamptz)) AS w(gte, lte)
      ),
      win_dates AS (
        SELECT
          d::date AS dt,
          to_char(d::date, 'YYYY-MM-DD') AS date_key,
          EXTRACT(ISODOW FROM d::date)::int AS civil_wd,
          CASE
            WHEN d::date = wb.lgte::date AND d::date = wb.llte::date
              AND (EXTRACT(HOUR FROM wb.lgte)::int * 60 + EXTRACT(MINUTE FROM wb.lgte)::int)
               <= (EXTRACT(HOUR FROM wb.llte)::int * 60 + EXTRACT(MINUTE FROM wb.llte)::int)
            THEN GREATEST(0, (EXTRACT(HOUR FROM wb.lgte)::int * 60 + EXTRACT(MINUTE FROM wb.lgte)::int) - 90)
            WHEN d::date = wb.lgte::date AND d::date < wb.llte::date
            THEN GREATEST(0, (EXTRACT(HOUR FROM wb.lgte)::int * 60 + EXTRACT(MINUTE FROM wb.lgte)::int) - 90)
            ELSE 0
          END AS min_start,
          CASE
            WHEN d::date = wb.lgte::date AND d::date = wb.llte::date
              AND (EXTRACT(HOUR FROM wb.lgte)::int * 60 + EXTRACT(MINUTE FROM wb.lgte)::int)
               <= (EXTRACT(HOUR FROM wb.llte)::int * 60 + EXTRACT(MINUTE FROM wb.llte)::int)
            THEN LEAST(1439, (EXTRACT(HOUR FROM wb.llte)::int * 60 + EXTRACT(MINUTE FROM wb.llte)::int) + 90)
            WHEN d::date > wb.lgte::date AND d::date = wb.llte::date
            THEN LEAST(1439, (EXTRACT(HOUR FROM wb.llte)::int * 60 + EXTRACT(MINUTE FROM wb.llte)::int) + 90)
            ELSE 1439
          END AS max_start
        FROM win_bounds wb
        CROSS JOIN LATERAL generate_series(wb.lgte::date, wb.llte::date, interval '1 day') AS d
      ),
      resolved_dates AS (
        SELECT
          wd.date_key,
          wd.min_start,
          wd.max_start,
          CASE
            WHEN COALESCE(scd."isSchoolDay", wd.civil_wd <= 5)
            THEN COALESCE(scd."timetableWeekday", wd.civil_wd)
            ELSE NULL
          END AS effective_wd
        FROM win_dates wd
        LEFT JOIN "SchoolCalendarDay" scd
          ON scd.date = wd.date_key AND scd.active = true
      )
      SELECT
        COALESCE((SELECT enabled FROM settings), false) AS enabled,
        (
          EXISTS (
            SELECT 1 FROM "TutorApplication"
            WHERE status = 'INTERVIEW'
              AND "invalidatedAt" IS NULL
              AND "interviewCompletedAt" IS NULL
              AND (("interviewAt" BETWEEN ${w0.gte} AND ${w0.lte}) OR ("interviewAt" BETWEEN ${w1.gte} AND ${w1.lte}))
          )
          OR EXISTS (
            SELECT 1 FROM "TutorMeeting"
            WHERE (date BETWEEN ${w0.gte} AND ${w0.lte}) OR (date BETWEEN ${w1.gte} AND ${w1.lte})
          )
          OR EXISTS (
            SELECT 1 FROM "SessionPlanCohort"
            WHERE status = 'SCHEDULED'
              AND "sourceInvalidated" = false
              AND (("startsAt" BETWEEN ${w0.gte} AND ${w0.lte}) OR ("startsAt" BETWEEN ${w1.gte} AND ${w1.lte}))
          )
        ) AS "hasDueNonRecurring",
        EXISTS (
          SELECT 1
          FROM "Pairing" p
          JOIN "Term" t ON t.id = p."termId"
          JOIN resolved_dates rd
            ON rd.effective_wd IS NOT NULL
           AND p."dayOfWeek" = rd.effective_wd
           AND p."startMin" BETWEEN rd.min_start AND rd.max_start
           AND (p."scheduleEffectiveFrom" IS NULL OR p."scheduleEffectiveFrom" <= rd.date_key)
          WHERE p."scheduleConfirmed" = true AND t.active = true
        ) AS "hasDueRecurring"`;
    if (
      probe &&
      (!probe.enabled || (!probe.hasDueNonRecurring && !probe.hasDueRecurring))
    ) {
      return 0;
    }
  }
  if (shouldStop?.()) return 0;
  const settings = await client.programSettings.findUnique({
    where: { id: "program" },
  });
  if (!settings?.emailNotificationsEnabled) return 0;
  const timeZone = settings.timeZone;
  let queued = 0;
  for (const kind of ["interview", "meeting"] as const) {
    if (shouldStop?.()) break;
    let cursor: string | undefined;
    do {
      if (shouldStop?.()) break;
      const paging = {
        orderBy: { id: "asc" as const },
        take: PAGE_SIZE,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      };
      const rows =
        kind === "interview"
          ? (
              await client.tutorApplication.findMany({
                ...paging,
                where: {
                  status: "INTERVIEW",
                  invalidatedAt: null,
                  interviewCompletedAt: null,
                  OR: windows.map((range) => ({ interviewAt: range })),
                },
                select: { id: true, interviewAt: true },
              })
            ).map((row) => ({ id: row.id, date: row.interviewAt! }))
          : await client.tutorMeeting.findMany({
              ...paging,
              where: { OR: windows.map((range) => ({ date: range })) },
              select: { id: true, date: true },
            });
      for (const row of rows) {
        if (shouldStop?.()) break;
        queued += await enqueueOccurrence(
          client,
          kind,
          row.id,
          row.date,
          timeZone,
          now,
          settings.notificationLocks,
          undefined,
          shouldStop,
        );
      }
      cursor = rows.length === PAGE_SIZE ? rows.at(-1)!.id : undefined;
    } while (cursor);
  }
  let cohortCursor: string | undefined;
  do {
    if (shouldStop?.()) break;
    const cohorts = await client.sessionPlanCohort.findMany({
      where: {
        status: "SCHEDULED",
        sourceInvalidated: false,
        OR: windows.map((range) => ({ startsAt: range })),
      },
      select: {
        id: true,
        startsAt: true,
        plan: { select: { timeZone: true } },
      },
      orderBy: { id: "asc" },
      take: PAGE_SIZE,
      ...(cohortCursor ? { cursor: { id: cohortCursor }, skip: 1 } : {}),
    });
    for (const cohort of cohorts) {
      if (shouldStop?.()) break;
      queued += await enqueueOccurrence(
        client,
        "tutoring_cohort",
        cohort.id,
        cohort.startsAt,
        cohort.plan.timeZone,
        now,
        settings.notificationLocks,
        undefined,
        shouldStop,
      );
    }
    cohortCursor =
      cohorts.length === PAGE_SIZE ? cohorts.at(-1)!.id : undefined;
  } while (cohortCursor);
  if (shouldStop?.()) return queued;
  // Enumerate only local dates touching either due window, including midnight/DST.
  const wallMinute = (instant: Date) => {
    const wall = programDateTimeInput(instant, timeZone);
    return Number(wall.slice(11, 13)) * 60 + Number(wall.slice(14, 16));
  };
  const dateStartMinRanges = (date: string) => {
    const pad = 90; // Covers DST transitions without skipping any due slot.
    const ranges: { gte: number; lte: number }[] = [];
    for (const range of windows) {
      const startDate = programDateKey(range.gte, timeZone);
      const endDate = programDateKey(range.lte, timeZone);
      if (date < startDate || date > endDate) continue;
      const gte =
        date === startDate ? Math.max(0, wallMinute(range.gte) - pad) : 0;
      const lte =
        date === endDate ? Math.min(1439, wallMinute(range.lte) + pad) : 1439;
      if (gte <= lte) ranges.push({ gte, lte });
      else {
        // DST fall-back can wrap wall-clock minutes backwards within a single date.
        ranges.push({ gte: 0, lte: 1439 });
      }
    }
    return ranges;
  };
  const dates = new Set<string>();
  for (const range of windows) {
    dates.add(programDateKey(range.gte, timeZone));
    dates.add(programDateKey(range.lte, timeZone));
  }
  const seen = new Set<string>();
  let supersededIds: string[] | undefined;
  let refreshSchedules: ReadonlyMap<string, SessionRefreshSchedule> | undefined;
  for (const date of dates) {
    if (shouldStop?.()) break;
    const weekday = (await resolveSchoolDay(client, date))
      .effectiveTimetableWeekday;
    if (weekday === null) continue;
    const minRanges = dateStartMinRanges(date);
    if (!minRanges.length) continue;
    supersededIds ??= await supersededPairingIds(client);
    refreshSchedules ??= await loadRefreshSchedules(client);
    let cursor: string | undefined;
    do {
      if (shouldStop?.()) break;
      const rows = await client.pairing.findMany({
        where: {
          id: { notIn: supersededIds },
          scheduleConfirmed: true,
          term: { active: true },
          dayOfWeek: weekday,
          AND: [
            { OR: minRanges.map((range) => ({ startMin: range })) },
            {
              OR: [
                { scheduleEffectiveFrom: null },
                { scheduleEffectiveFrom: { lte: date } },
              ],
            },
          ],
        },
        select: { id: true, groupId: true, startMin: true },
        orderBy: { id: "asc" },
        take: PAGE_SIZE,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      });
      for (const row of rows) {
        if (shouldStop?.()) break;
        const key = `${date}:${row.groupId ?? row.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        if (
          !Number.isInteger(row.startMin) ||
          row.startMin < 0 ||
          row.startMin >= 1440
        ) {
          continue;
        }
        let startsAt: Date;
        try {
          startsAt = parseProgramDateTime(
            `${date}T${String(Math.floor(row.startMin / 60)).padStart(2, "0")}:${String(row.startMin % 60).padStart(2, "0")}`,
            timeZone,
          );
        } catch {
          continue;
        }
        queued += await enqueueOccurrence(
          client,
          row.groupId ? "tutoring_group" : "tutoring",
          row.groupId ?? row.id,
          startsAt,
          timeZone,
          now,
          settings.notificationLocks,
          refreshSchedules,
          shouldStop,
        );
      }
      cursor = rows.length === PAGE_SIZE ? rows.at(-1)!.id : undefined;
    } while (cursor);
  }
  return queued;
}

/** Revalidate source, recipient, preference, address and exact immutable queue
 * snapshot immediately before SMTP. Already in-flight mail cannot be recalled. */
export async function validateEventReminder(
  client: DomainDb,
  row: {
    userId: string | null;
    recipient: string;
    event: string;
    context: unknown;
    reminderKey?: string | null;
    destination?: string | null;
  },
  now = new Date(),
  options?: { preloadedCohort?: PreloadedReminderCohort | null },
) {
  const parsed = eventReminderContextSchema.safeParse(row.context);
  if (!parsed.success || !row.userId) return false;
  const context = parsed.data;
  if (
    row.event !== eventForReminderKind(context.kind) ||
    row.reminderKey !== reminderKey(context, row.userId, row.recipient) ||
    !reminderIsDue(new Date(context.startsAt), context.leadMinutes, now)
  ) {
    return false;
  }
  const settings = await client.programSettings.findUnique({
    where: { id: "program" },
  });
  if (
    !settings?.emailNotificationsEnabled ||
    (context.kind !== "tutoring_cohort" &&
      settings.timeZone !== context.timeZone)
  ) {
    return false;
  }
  const current = await resolveReminderOccurrence(
    client,
    context.kind,
    context.sourceId,
    new Date(context.startsAt),
    context.timeZone,
    false,
    options?.preloadedCohort,
    now,
  );
  if (!current) return false;
  if (JSON.stringify(current.recurrence) !== JSON.stringify(context.recurrence)) {
    return false;
  }
  const user = await client.user.findFirst({
    where: {
      AND: [
        { id: row.userId },
        reminderAccountWhere(settings.notificationLocks),
        current.userWhere,
      ],
    },
    include: eventReminderAccountInclude,
  });
  if (
    !user ||
    !eligibleReminderAddresses(user, settings.notificationLocks).includes(
      row.recipient,
    )
  ) {
    return false;
  }
  const resolved = await current.resolveRecipient(client, user);
  return (
    !!resolved &&
    resolved.fingerprint === context.fingerprint &&
    (row.destination === undefined ||
      row.destination === resolved.destination) &&
    JSON.stringify(context.emailDetail) ===
      JSON.stringify(
        formatReminderDetail(
          context.kind,
          resolved.label,
          context.leadMinutes,
        ),
      )
  );
}
