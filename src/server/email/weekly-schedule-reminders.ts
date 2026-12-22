import { createHash } from "node:crypto";
import type { Prisma } from "../../../generated/prisma";
import { normalizeEmailLocale, type EmailLocale } from "~/lib/email-locale";
import {
  effectiveNotificationPreference,
  notificationLockFor,
} from "~/lib/notification-categories";
import { portalAccess } from "~/lib/portal-access";
import {
  parseProgramDateTime,
  programDateKey,
  programDayStart,
} from "~/lib/program-time";
import {
  resolveSchoolCalendarDay,
  type SchoolCalendarOverride,
} from "~/lib/school-calendar";
import {
  filterPlanSubjectsForTutees,
  isEffectiveTuteeExcuse,
} from "~/lib/tutee-excuse";
import {
  WEEKLY_SCHEDULE_CATEGORY,
  WEEKLY_SCHEDULE_EVENT,
  WEEKLY_SCHEDULE_MAX_ITEMS,
  WEEKLY_SCHEDULE_WINDOW_MS,
  addWeeklyScheduleDays,
  currentWeeklyScheduleWindow,
  isWeeklyScheduleReminderDue,
  parseWeeklyScheduleContext,
  resolveWeeklyScheduleRoleScope,
  weeklyScheduleDestination,
  weeklyScheduleIsoWeekday,
  type WeeklyScheduleCalendarNotice,
  type WeeklyScheduleContext,
  type WeeklyScheduleItem,
  type WeeklyScheduleRoleScope,
  type WeeklyScheduleWindow,
} from "~/lib/weekly-schedule-reminder";
import { db } from "~/server/db";
import {
  pairingEvidenceIds,
  supersededPairingIds,
} from "~/server/participant-execution";
import { findAccountPolicy } from "~/server/policy-acceptance";
import { getFeatures } from "~/server/program/features";
import { getProgramTimingSettings } from "~/server/program/timing-settings-reader";
import {
  admitRecoveryGenericDelivery,
  finishRecoveryGenericDelivery,
  type RecoveryGenericDeliveryGuard,
} from "~/server/recovery/delivery-effects";
import { readCurrentSessionReminderCohort } from "~/server/session-planning";
import {
  effectiveOfferCutoffAt,
  readSessionRefreshSchedules,
  sessionExceedsRefresh,
  sessionRefreshSuppressed,
  type SessionRefreshSchedule,
} from "~/server/session-planning/refresh-boundary";
import {
  inTransaction,
  type DomainDb,
  type TransactionDb,
} from "~/server/transactions";
import {
  isReminderSourceBusy,
  ReminderSourceBusy,
} from "./reminder-source-locks";

const PAGE_SIZE = 100;

const hash = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

const safeLabel = (value: string, maxLen = 160) =>
  value.replace(/\s+/g, " ").trim().slice(0, maxLen);

/** Join up to 3 unique non-empty labels with `(+N)` overflow while respecting a strict max length. */
function joinBoundedLabels(
  values: readonly string[],
  separator: string,
  maxLen: number,
): string {
  const unique = [
    ...new Set(values.map((value) => safeLabel(value, 80)).filter(Boolean)),
  ];
  if (!unique.length) return "";
  const suffix = unique.length > 3 ? ` (+${unique.length - 3})` : "";
  const joined = `${unique.slice(0, 3).join(separator)}${suffix}`;
  if (joined.length <= maxLen) return joined;
  if (suffix.length < maxLen) {
    return `${unique.slice(0, 3).join(separator).slice(0, maxLen - suffix.length).trimEnd()}${suffix}`;
  }
  return joined.slice(0, maxLen).trimEnd();
}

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

const accountInclude = {
  emails: true,
  notificationPreferences: { where: { category: "reminders" } },
  schoolDeparture: true,
  tutor: { select: { id: true, status: true } },
  student: { select: { id: true, status: true } },
} satisfies Prisma.UserInclude;

type Account = Prisma.UserGetPayload<{ include: typeof accountInclude }>;

function accountWhere(locks?: unknown): Prisma.UserWhereInput {
  return {
    AND: notificationLockFor(locks, "reminders").emailLocked
      ? []
      : [
          {
            OR: [
              {
                notificationPreferences: {
                  some: { category: "reminders", emailEnabled: true },
                },
              },
              {
                emailEventReminders: true,
                notificationPreferences: { none: { category: "reminders" } },
              },
            ],
          },
        ],
    suspendedAt: null,
    mergedIntoId: null,
    recoveryVoidedAt: null,
    role: { not: "VIEWER" },
    OR: [{ schoolDeparture: null }, { schoolDeparture: { reason: null } }],
  };
}

function eligibleAddresses(user: Account, locks?: unknown): string[] {
  if (
    !effectiveNotificationPreference(
      user,
      "reminders",
      user.notificationPreferences,
      locks,
    ).emailEnabled ||
    !portalAccess(user).canParticipate
  ) {
    return [];
  }
  return user.emails
    .filter(
      (address) =>
        address.verifiedAt !== null &&
        (address.email === user.email || user.emailSecondaryRecipients),
    )
    .map((address) => address.email);
}

type ProgramCalendarRange = {
  date: string;
  endDate: string;
  schedulingEffect: string;
};

type SharedWeekContext = {
  window: WeeklyScheduleWindow;
  now: Date;
  weekDates: string[];
  weekStartsAt: Date;
  weekEndsBefore: Date;
  features: { MEETINGS: boolean; INTERVIEWS: boolean };
  schoolOverrides: SchoolCalendarOverride[];
  programRanges: ProgramCalendarRange[];
  calendarNotices: WeeklyScheduleCalendarNotice[];
  supersededIds: string[];
  refreshSchedules: Map<string, SessionRefreshSchedule>;
  notificationLocks: unknown;
};

function computeCalendarNotices(
  weekStartDate: string,
  weekEndDate: string,
  overrides: readonly SchoolCalendarOverride[],
  programRanges: readonly ProgramCalendarRange[],
): WeeklyScheduleCalendarNotice[] {
  const notices: WeeklyScheduleCalendarNotice[] = [];
  const sortedOverrides = [...overrides]
    .filter(
      (row) =>
        row.active && row.date >= weekStartDate && row.date <= weekEndDate,
    )
    .sort((a, b) => a.date.localeCompare(b.date));

  for (const row of sortedOverrides) {
    const civilWeekday = weeklyScheduleIsoWeekday(row.date);
    const defaultSchoolDay = civilWeekday <= 5;
    const resolved = resolveSchoolCalendarDay(row.date, [row]);
    if (
      resolved.isSchoolDay !== defaultSchoolDay ||
      (resolved.isSchoolDay &&
        resolved.effectiveTimetableWeekday !== civilWeekday)
    ) {
      notices.push({
        kind: "school_day_override",
        date: row.date,
        isSchoolDay: resolved.isSchoolDay,
        timetableWeekday: resolved.effectiveTimetableWeekday,
      });
    }
  }

  const sortedRanges = [...programRanges]
    .filter((row) => row.date <= weekEndDate && row.endDate >= weekStartDate)
    .sort(
      (a, b) =>
        a.date.localeCompare(b.date) || a.endDate.localeCompare(b.endDate),
    );

  for (const range of sortedRanges) {
    notices.push({
      kind: "tutoring_pause",
      startDate: range.date < weekStartDate ? weekStartDate : range.date,
      endDate: range.endDate > weekEndDate ? weekEndDate : range.endDate,
      schedulingEffect: range.schedulingEffect,
    });
  }

  return notices.slice(0, 14);
}

async function loadSharedWeekContext(
  client: DomainDb,
  window: WeeklyScheduleWindow,
  notificationLocks: unknown,
  now: Date,
): Promise<SharedWeekContext> {
  const weekDates = Array.from({ length: 7 }, (_, index) =>
    addWeeklyScheduleDays(window.weekStartDate, index),
  );
  const weekStartsAt = programDayStart(window.weekStartDate, window.timeZone);
  const weekEndsBefore = programDayStart(
    addWeeklyScheduleDays(window.weekEndDate, 1),
    window.timeZone,
  );
  const [
    features,
    schoolOverrides,
    programRanges,
    supersededIds,
    refreshSchedules,
  ] = await Promise.all([
    getFeatures(client),
    client.schoolCalendarDay.findMany({
      where: {
        active: true,
        date: { gte: window.weekStartDate, lte: window.weekEndDate },
      },
      select: {
        date: true,
        isSchoolDay: true,
        timetableWeekday: true,
        active: true,
      },
    }),
    client.programCalendarDay.findMany({
      where: {
        active: true,
        date: { lte: window.weekEndDate },
        endDate: { gte: window.weekStartDate },
      },
      select: {
        date: true,
        endDate: true,
        schedulingEffect: true,
      },
    }),
    supersededPairingIds(client),
    typeof client.scheduledProgramRefresh?.findMany === "function"
      ? readSessionRefreshSchedules(client)
      : Promise.resolve(new Map<string, SessionRefreshSchedule>()),
  ]);

  return {
    window,
    now,
    weekDates,
    weekStartsAt,
    weekEndsBefore,
    features: {
      MEETINGS: features.MEETINGS,
      INTERVIEWS: features.INTERVIEWS,
    },
    schoolOverrides,
    programRanges,
    calendarNotices: computeCalendarNotices(
      window.weekStartDate,
      window.weekEndDate,
      schoolOverrides,
      programRanges,
    ),
    supersededIds,
    refreshSchedules,
    notificationLocks,
  };
}

function hasProgramCalendarRangeOnDate(
  ranges: readonly ProgramCalendarRange[],
  date: string,
  noticeOnly: boolean,
): boolean {
  return ranges.some(
    (range) =>
      range.date <= date &&
      range.endDate >= date &&
      (!noticeOnly || range.schedulingEffect === "NOTICE"),
  );
}

function formatClockInput(date: string, minute: number): string {
  const hh = String(Math.floor(minute / 60)).padStart(2, "0");
  const mm = String(minute % 60).padStart(2, "0");
  return `${date}T${hh}:${mm}`;
}

function dateInWeek(
  date: string | null | undefined,
  weekStartDate: string,
  weekEndDate: string,
): boolean {
  return Boolean(date && date >= weekStartDate && date <= weekEndDate);
}

/**
 * `Term.startDate` and `Term.endDate` are stored as calendar dates at UTC
 * midnight (`YYYY-MM-DDT00:00:00.000Z`; see `src/lib/meeting-quarter.ts` and
 * `src/server/recovery/operator-provenance.ts`). Extract the UTC calendar date
 * key directly instead of converting through the program timezone—otherwise
 * negative-offset timezones such as `America/New_York` shift UTC midnight back
 * by one calendar day—and compare against the session's program-local `YYYY-MM-DD`.
 */
function termDateKey(value: Date | null | undefined): string | null {
  if (!value) return null;
  const ms = value.getTime();
  return Number.isFinite(ms) ? value.toISOString().slice(0, 10) : null;
}

export type EvaluatedWeeklySchedule = {
  userId: string;
  recipients: string[];
  locale: EmailLocale;
  roleScope: WeeklyScheduleRoleScope;
  destination: "/schedule#sessions" | "/student?view=schedule#sessions";
  items: WeeklyScheduleItem[];
  truncatedCount: number;
  calendarNotices: WeeklyScheduleCalendarNotice[];
  pendingRescheduleCount: number;
  fingerprint: string;
};

type CohortReadOptions = {
  readOnly?: boolean;
  prelockedUsers?: boolean;
  skipIsolationUpgrade?: boolean;
};

async function countPendingReschedules(
  client: DomainDb,
  userId: string,
  activeTutorId: string | null,
  activeTuteeIds: readonly string[],
  execPlanIds: readonly string[],
  weekStartDate: string,
  weekEndDate: string,
  refreshSchedules: ReadonlyMap<string, SessionRefreshSchedule>,
  now: Date,
): Promise<number> {
  if (typeof client.sessionPlanningRequest?.findMany !== "function") {
    return 0;
  }

  const activeTuteeIdSet = new Set(activeTuteeIds);

  const transferredResponses =
    typeof client.sessionResponseExecution?.findMany === "function"
      ? await client.sessionResponseExecution.findMany({
          where: { userId },
          select: { responseId: true },
        })
      : [];
  const transferredResponseIds = transferredResponses.map(
    (row) => row.responseId,
  );

  const requestOr: Prisma.SessionPlanningRequestWhereInput[] = [
    {
      status: "PENDING",
      offers: {
        some: {
          responses: {
            some: {
              state: "PENDING",
              ...(transferredResponseIds.length > 0
                ? {
                    OR: [
                      { actorUserId: userId },
                      { id: { in: transferredResponseIds } },
                    ],
                  }
                : { actorUserId: userId }),
            },
          },
        },
      },
    },
  ];
  if (activeTutorId) {
    requestOr.push({
      status: "SPLIT_REQUESTED",
      plan:
        execPlanIds.length > 0
          ? {
              OR: [
                { tutorId: activeTutorId },
                { id: { in: [...execPlanIds] } },
              ],
            }
          : { tutorId: activeTutorId },
    });
  }

  const candidateRequests = await client.sessionPlanningRequest.findMany({
    where: { OR: requestOr },
    select: {
      id: true,
      status: true,
      cohortId: true,
      currentOfferId: true,
      plan: {
        select: {
          id: true,
          tutorId: true,
          originalDate: true,
          termId: true,
          participants: { select: { id: true, tuteeId: true } },
        },
      },
      offers: {
        select: {
          id: true,
          date: true,
          startsAt: true,
          endsAt: true,
          cutoffAt: true,
          responses: {
            where: { state: "PENDING" },
            select: {
              id: true,
              actorKey: true,
              actorUserId: true,
              deadline: true,
            },
          },
        },
      },
    },
  });

  const candidateSuggestions =
    activeTutorId &&
    typeof client.sessionPlanningSuggestion?.findMany === "function"
      ? await client.sessionPlanningSuggestion.findMany({
          where: {
            usedAt: null,
            plan:
              execPlanIds.length > 0
                ? {
                    OR: [
                      { tutorId: activeTutorId },
                      { id: { in: [...execPlanIds] } },
                    ],
                  }
                : { tutorId: activeTutorId },
          },
          select: {
            id: true,
            planId: true,
            cohortId: true,
            sourceVersion: true,
            date: true,
            plan: { select: { tutorId: true, originalDate: true, termId: true } },
          },
        })
      : [];

  if (candidateRequests.length === 0 && candidateSuggestions.length === 0) {
    return 0;
  }

  const cohortIds = [
    ...new Set([
      ...candidateRequests.map((req) => req.cohortId),
      ...candidateSuggestions.map((sug) => sug.cohortId),
    ]),
  ];
  const planIds = [
    ...new Set([
      ...candidateRequests.map((req) => req.plan.id),
      ...candidateSuggestions.map((sug) => sug.planId),
    ]),
  ];
  const currentResponseIds = candidateRequests.flatMap((req) => {
    if (req.status !== "PENDING" || !req.currentOfferId) return [];
    const currentOffer = req.offers.find(
      (offer) => offer.id === req.currentOfferId,
    );
    return currentOffer ? currentOffer.responses.map((res) => res.id) : [];
  });
  const requestParticipantIds = [
    ...new Set(
      candidateRequests.flatMap((req) =>
        (req.plan.participants ?? []).map((participant) => participant.id),
      ),
    ),
  ];

  const [cohorts, planExecutions, responseExecutions, participantExecutions] =
    await Promise.all([
      cohortIds.length > 0
        ? client.sessionPlanCohort.findMany({
            where: { id: { in: cohortIds } },
            select: {
              id: true,
              date: true,
              startsAt: true,
              endsAt: true,
              status: true,
              version: true,
              sourceInvalidated: true,
              refreshSuppressed: true,
              plan: { select: { termId: true } },
            },
          })
        : Promise.resolve([]),
      planIds.length > 0 &&
      typeof client.sessionPlanExecution?.findMany === "function"
        ? client.sessionPlanExecution.findMany({
            where: { planId: { in: planIds } },
            select: { planId: true, tutorId: true },
          })
        : Promise.resolve([]),
      currentResponseIds.length > 0 &&
      typeof client.sessionResponseExecution?.findMany === "function"
        ? client.sessionResponseExecution.findMany({
            where: { responseId: { in: currentResponseIds } },
            select: {
              responseId: true,
              userId: true,
              profileKind: true,
              profileId: true,
            },
          })
        : Promise.resolve([]),
      requestParticipantIds.length > 0 &&
      typeof client.sessionParticipantExecution?.findMany === "function"
        ? client.sessionParticipantExecution.findMany({
            where: { participantId: { in: requestParticipantIds } },
            select: { participantId: true, tuteeId: true },
          })
        : Promise.resolve([]),
    ]);

  const cohortById = new Map(cohorts.map((row) => [row.id, row]));
  const planTutorById = new Map(
    planExecutions.map((row) => [row.planId, row.tutorId]),
  );
  const responseExecById = new Map(
    responseExecutions.map((row) => [row.responseId, row]),
  );
  const participantTuteeById = new Map(
    participantExecutions.map((row) => [row.participantId, row.tuteeId]),
  );

  // Lazy-load active TUTEE consolidations only if a candidate tutee response
  // references a source profile ID not directly in activeTuteeIdSet.
  let consolidatedTuteeTargetBySource: Map<string, string> | null = null;
  const resolveConsolidatedTuteeId = async (id: string): Promise<string> => {
    if (activeTuteeIdSet.has(id) || activeTuteeIdSet.size === 0) return id;
    if (consolidatedTuteeTargetBySource === null) {
      const rows =
        typeof client.participantConsolidation?.findMany === "function"
          ? await client.participantConsolidation.findMany({
              where: { kind: "TUTEE", active: true },
              select: { sourceId: true, targetId: true },
            })
          : [];
      consolidatedTuteeTargetBySource = new Map(
        rows.map((row) => [row.sourceId, row.targetId]),
      );
    }
    const visited = new Set<string>();
    let current = id;
    while (!visited.has(current)) {
      visited.add(current);
      const next = consolidatedTuteeTargetBySource.get(current);
      if (!next) return current;
      current = next;
    }
    return current;
  };

  let count = 0;

  for (const req of candidateRequests) {
    const cohort = cohortById.get(req.cohortId);
    if (
      cohort?.status !== "SCHEDULED" ||
      cohort.sourceInvalidated ||
      cohort.refreshSuppressed ||
      cohort.startsAt <= now
    ) {
      continue;
    }
    const termId = cohort.plan?.termId ?? req.plan.termId;
    const refreshSchedule = termId ? refreshSchedules.get(termId) : undefined;
    if (sessionRefreshSuppressed(cohort, refreshSchedule, now)) {
      continue;
    }

    const currentOffer = req.currentOfferId
      ? req.offers.find((offer) => offer.id === req.currentOfferId)
      : undefined;
    const touchesWeek =
      dateInWeek(req.plan.originalDate, weekStartDate, weekEndDate) ||
      dateInWeek(cohort.date, weekStartDate, weekEndDate) ||
      dateInWeek(currentOffer?.date, weekStartDate, weekEndDate);
    if (!touchesWeek) continue;

    if (req.status === "SPLIT_REQUESTED") {
      if (currentOffer && sessionExceedsRefresh(currentOffer, refreshSchedule)) {
        continue;
      }
      const effectiveTutorId =
        planTutorById.get(req.plan.id) ?? req.plan.tutorId;
      if (activeTutorId && effectiveTutorId === activeTutorId) {
        count++;
      }
      continue;
    }

    if (req.status === "PENDING" && currentOffer) {
      if (sessionExceedsRefresh(currentOffer, refreshSchedule)) {
        continue;
      }
      const effectiveCutoffAt = effectiveOfferCutoffAt(
        currentOffer.cutoffAt,
        currentOffer.startsAt,
        cohort.startsAt,
      );
      if (effectiveCutoffAt <= now) {
        continue;
      }

      let userHasPendingResponse = false;
      for (const res of currentOffer.responses) {
        if (res.deadline !== null && res.deadline <= now) {
          continue;
        }
        const exec = responseExecById.get(res.id);
        const effectiveUserId = exec?.userId ?? res.actorUserId;
        if (effectiveUserId !== userId) {
          continue;
        }
        if (exec?.profileKind && exec.profileId) {
          const kind = exec.profileKind.toLowerCase();
          if (kind === "tutor") {
            if (activeTutorId !== null && exec.profileId === activeTutorId) {
              userHasPendingResponse = true;
              break;
            }
          } else if (kind === "tutee") {
            const resolvedTuteeId = await resolveConsolidatedTuteeId(
              exec.profileId,
            );
            if (activeTuteeIdSet.has(resolvedTuteeId)) {
              userHasPendingResponse = true;
              break;
            }
          }
          continue;
        }

        if (res.actorKey.startsWith("tutor:")) {
          if (!activeTutorId) continue;
          const rawTutorId = res.actorKey.slice("tutor:".length);
          const effectiveTutorId =
            rawTutorId === req.plan.tutorId
              ? (planTutorById.get(req.plan.id) ?? rawTutorId)
              : rawTutorId;
          if (effectiveTutorId === activeTutorId) {
            userHasPendingResponse = true;
            break;
          }
        } else if (res.actorKey.startsWith("tutee:")) {
          if (activeTuteeIdSet.size === 0) continue;
          const rawTuteeId = res.actorKey.slice("tutee:".length);
          const participant = (req.plan.participants ?? []).find(
            (row) => row.tuteeId === rawTuteeId,
          );
          const mappedTuteeId = participant
            ? (participantTuteeById.get(participant.id) ?? rawTuteeId)
            : rawTuteeId;
          const resolvedTuteeId = await resolveConsolidatedTuteeId(mappedTuteeId);
          if (activeTuteeIdSet.has(resolvedTuteeId)) {
            userHasPendingResponse = true;
            break;
          }
        }
      }
      if (userHasPendingResponse) count++;
    }
  }

  for (const sug of candidateSuggestions) {
    const effectiveTutorId =
      planTutorById.get(sug.planId) ?? sug.plan.tutorId;
    if (!activeTutorId || effectiveTutorId !== activeTutorId) continue;

    const cohort = cohortById.get(sug.cohortId);
    if (
      cohort?.status !== "SCHEDULED" ||
      cohort.sourceInvalidated ||
      cohort.refreshSuppressed ||
      cohort.version !== sug.sourceVersion ||
      cohort.startsAt <= now
    ) {
      continue;
    }
    const termId = cohort.plan?.termId ?? sug.plan.termId;
    const refreshSchedule = termId ? refreshSchedules.get(termId) : undefined;
    if (sessionRefreshSuppressed(cohort, refreshSchedule, now)) {
      continue;
    }

    const touchesWeek =
      dateInWeek(sug.date, weekStartDate, weekEndDate) ||
      dateInWeek(sug.plan.originalDate, weekStartDate, weekEndDate) ||
      dateInWeek(cohort.date, weekStartDate, weekEndDate);
    if (touchesWeek) count++;
  }

  return count;
}

async function evaluateUserWeeklySchedule(
  client: DomainDb,
  user: Account,
  shared: SharedWeekContext,
  cohortReadOptions: CohortReadOptions = { readOnly: true },
): Promise<EvaluatedWeeklySchedule | null> {
  const recipients = eligibleAddresses(user, shared.notificationLocks);
  if (!recipients.length) return null;

  const activeTutorId =
    user.tutorId && !user.tutorAccessRevoked && user.tutor?.status === "ACTIVE"
      ? user.tutorId
      : null;

  const activeTuteeIdSet = new Set<string>();
  // Match the production tutee consent boundary (trpc.ts / student/layout.tsx /
  // session-planning/index.ts / session-planning-calendar.ts): dual-role accounts
  // (user.tutorId != null, even if tutor access is revoked or inactive) must accept
  // tutee-policy before receiving tutee-role schedule items or pending-reschedule counts.
  const canUseTuteeRole =
    user.tuteeMember &&
    (!user.tutorId ||
      Boolean(await findAccountPolicy(client, user.id, "tutee-policy")));
  if (canUseTuteeRole) {
    if (user.studentId && user.student?.status === "ACTIVE") {
      activeTuteeIdSet.add(user.studentId);
    }
    const ownerships = await client.studentProfileOwnership.findMany({
      where: { userId: user.id },
      select: { tuteeId: true },
    });
    if (ownerships.length > 0) {
      const ownedTutees = await client.tutee.findMany({
        where: {
          id: { in: ownerships.map((row) => row.tuteeId) },
          status: "ACTIVE",
        },
        select: { id: true },
      });
      for (const row of ownedTutees) activeTuteeIdSet.add(row.id);
    }
  }
  const activeTuteeIds = [...activeTuteeIdSet].sort();

  if (!activeTutorId && activeTuteeIds.length === 0) return null;

  const items: WeeklyScheduleItem[] = [];
  const { weekStartDate, weekEndDate, timeZone } = shared.window;

  // 1. Dated published cohorts (SessionPlanCohort) for next week.
  const [execPlans, execParticipants] = await Promise.all([
    activeTutorId
      ? client.sessionPlanExecution.findMany({
          where: { tutorId: activeTutorId },
          select: { planId: true },
        })
      : Promise.resolve([]),
    activeTuteeIds.length > 0
      ? client.sessionParticipantExecution.findMany({
          where: { tuteeId: { in: activeTuteeIds } },
          select: { participantId: true },
        })
      : Promise.resolve([]),
  ]);
  const execPlanIds = execPlans.map((row) => row.planId);

  const cohortOr: Prisma.SessionPlanCohortWhereInput[] = [];
  if (activeTutorId) {
    cohortOr.push({ plan: { tutorId: activeTutorId } });
    if (execPlanIds.length > 0) {
      cohortOr.push({ planId: { in: execPlanIds } });
    }
  }
  if (activeTuteeIds.length > 0) {
    cohortOr.push({
      participants: {
        some: {
          status: "SCHEDULED",
          tuteeId: { in: activeTuteeIds },
        },
      },
    });
    if (execParticipants.length > 0) {
      cohortOr.push({
        participants: {
          some: {
            status: "SCHEDULED",
            id: { in: execParticipants.map((row) => row.participantId) },
          },
        },
      });
    }
  }

  const candidateCohorts =
    cohortOr.length > 0
      ? await client.sessionPlanCohort.findMany({
          where: {
            status: "SCHEDULED",
            sourceInvalidated: false,
            refreshSuppressed: false,
            date: { gte: weekStartDate, lte: weekEndDate },
            OR: cohortOr,
          },
          select: { id: true },
          orderBy: [{ startsAt: "asc" }, { id: "asc" }],
        })
      : [];

  for (const candidate of candidateCohorts) {
    const cohort = await readCurrentSessionReminderCohort(
      client,
      candidate.id,
      cohortReadOptions,
    );
    if (!cohort) continue;
    if (cohort.plan.timeZone !== timeZone) continue;
    if (cohort.date < weekStartDate || cohort.date > weekEndDate) continue;
    if (hasProgramCalendarRangeOnDate(shared.programRanges, cohort.date, true)) {
      continue;
    }
    if (
      cohort.plan.termId &&
      sessionRefreshSuppressed(
        cohort,
        shared.refreshSchedules.get(cohort.plan.termId),
        shared.now,
      )
    ) {
      continue;
    }

    // `readCurrentSessionReminderCohort` remaps `plan.participants[i].tuteeId`
    // to the execution-transferred tutee ID while preserving the original
    // participant tutee ID at `cohort.evidence.tuteeIds[i]`. Capture both IDs
    // before filtering/sorting, and resolve `SessionParticipantExecution` /
    // `SessionPlanParticipant` lazily when excuses are present so transfers
    // match even if `evidence.tuteeIds` is not length-aligned or no
    // `SessionPlanExecution` row exists.
    const alignedEvidence =
      cohort.evidence.tuteeIds.length === cohort.plan.participants.length;
    const scheduledParticipants = cohort.plan.participants
      .map((person, index) => ({
        person,
        originalTuteeId: alignedEvidence
          ? cohort.evidence.tuteeIds[index]
          : undefined,
      }))
      .filter(
        ({ person }) =>
          person.cohortId === cohort.id &&
          person.status === "SCHEDULED" &&
          !person.calendarSuppressed &&
          !person.tutoringPauseSuppressed &&
          person.tutee.status === "ACTIVE",
      )
      .sort((a, b) => a.person.tuteeId.localeCompare(b.person.tuteeId));
    if (!scheduledParticipants.length) continue;

    const effectiveExcuses =
      typeof client.sessionTuteeExcuse?.findMany === "function"
        ? await client.sessionTuteeExcuse.findMany({
            where: {
              cohortId: cohort.id,
              status: { in: ["EXCUSED", "APPROVED"] },
            },
            select: { tuteeId: true, status: true },
          })
        : [];
    const excusedTuteeIds = new Set(
      effectiveExcuses
        .filter((row) => isEffectiveTuteeExcuse(row.status))
        .map((row) => row.tuteeId),
    );

    const executionByParticipantId = new Map<string, string>();
    const dbOriginalByParticipantId = new Map<string, string>();
    if (excusedTuteeIds.size > 0) {
      const participantIds = scheduledParticipants
        .map(({ person }) => person.id)
        .filter((id): id is string => typeof id === "string" && id.length > 0);
      if (participantIds.length > 0) {
        const [mappings, originals] = await Promise.all([
          typeof client.sessionParticipantExecution?.findMany === "function"
            ? client.sessionParticipantExecution.findMany({
                where: { participantId: { in: participantIds } },
                select: { participantId: true, tuteeId: true },
              })
            : Promise.resolve([]),
          !alignedEvidence &&
          typeof client.sessionPlanParticipant?.findMany === "function"
            ? client.sessionPlanParticipant.findMany({
                where: { id: { in: participantIds } },
                select: { id: true, tuteeId: true },
              })
            : Promise.resolve([]),
        ]);
        for (const mapping of mappings) {
          executionByParticipantId.set(mapping.participantId, mapping.tuteeId);
        }
        for (const row of originals) {
          dbOriginalByParticipantId.set(row.id, row.tuteeId);
        }
      }
    }

    const participantEntries = scheduledParticipants.map(
      ({ person, originalTuteeId }) => {
        const identityIds = new Set<string>([person.tuteeId]);
        if (originalTuteeId) identityIds.add(originalTuteeId);
        const mappedExec = executionByParticipantId.get(person.id);
        if (mappedExec) identityIds.add(mappedExec);
        const dbOriginal = dbOriginalByParticipantId.get(person.id);
        if (dbOriginal) identityIds.add(dbOriginal);
        return { person, identityIds };
      },
    );
    const excludedIdentityIds = new Set<string>(excusedTuteeIds);
    const activeEntries: typeof participantEntries = [];
    for (const entry of participantEntries) {
      let isExcused = false;
      for (const id of entry.identityIds) {
        if (excusedTuteeIds.has(id)) {
          isExcused = true;
          break;
        }
      }
      if (isExcused) {
        for (const id of entry.identityIds) excludedIdentityIds.add(id);
      } else {
        activeEntries.push(entry);
      }
    }
    if (!activeEntries.length) continue;

    const participants = activeEntries.map(({ person }) => person);
    const students = participants.map((person) => person.tuteeId);
    const allScheduledStudentSet = new Set(
      scheduledParticipants.map(({ person }) => person.tuteeId),
    );
    const assignmentCoversTutees = (
      row: (typeof cohort.plan.assignments)[number],
      targetIds: ReadonlySet<string>,
    ) => {
      const releasedForPairing = new Set<string>();
      const activeContinued: string[] = [];
      for (const member of cohort.plan.continuationMembers) {
        if (member.pairingId !== row.pairingId) continue;
        if (member.releasedAt != null) {
          releasedForPairing.add(member.tuteeId);
        } else {
          activeContinued.push(member.tuteeId);
        }
      }
      const original = Array.isArray(row.tuteeIds)
        ? row.tuteeIds.filter(
            (id): id is string =>
              typeof id === "string" && !releasedForPairing.has(id),
          )
        : [];
      return (
        original.some((id) => targetIds.has(id)) ||
        activeContinued.some(
          (id) => !releasedForPairing.has(id) && targetIds.has(id),
        )
      );
    };
    const scheduledStudentSet = new Set(students);
    const assignments = cohort.plan.assignments.filter((row) =>
      assignmentCoversTutees(row, scheduledStudentSet),
    );
    if (!assignments.length) continue;

    const allScheduledPairingIds = cohort.plan.assignments
      .filter((row) => assignmentCoversTutees(row, allScheduledStudentSet))
      .map((row) => row.pairingId);
    const activeAttendanceTuteeIds = [
      ...new Set([
        ...activeEntries.flatMap(({ identityIds }) => [...identityIds]),
        ...(!alignedEvidence
          ? cohort.evidence.tuteeIds.filter(
              (id) => !excludedIdentityIds.has(id),
            )
          : []),
      ]),
    ];
    const dayStart = new Date(`${cohort.date}T00:00:00Z`);
    const suppressedByAttendance = await client.session.count({
      where: {
        date: { gte: dayStart, lt: new Date(dayStart.getTime() + 86_400_000) },
        AND: [
          {
            OR: [
              { planningCohortId: cohort.id },
              {
                planningCohortId: null,
                pairingId: { in: allScheduledPairingIds },
                startMin: 0,
                endMin: 0,
              },
              {
                pairingId: { in: allScheduledPairingIds },
                startMin: { lt: cohort.endMin },
                endMin: { gt: cohort.startMin },
              },
            ],
          },
          {
            OR: [
              { tutorStatus: { in: ["TUTOR_ABSENT", "RESCHEDULED"] } },
              {
                tutees: {
                  some: {
                    tuteeId: {
                      in: activeAttendanceTuteeIds,
                    },
                    status: { in: ["EXCUSED_ABSENT", "UNEXCUSED_ABSENT"] },
                  },
                },
              },
            ],
          },
        ],
      },
    });
    if (suppressedByAttendance > 0) continue;

    const room = cohort.roomId
      ? await client.room.findUnique({
          where: { id: cohort.roomId },
          select: { name: true },
        })
      : null;

    const subjectLabel =
      joinBoundedLabels(
        assignments.map((row) => row.subject),
        " / ",
        160,
      ) || "Tutoring";
    const tutorName = safeLabel(cohort.plan.tutor.englishName, 80) || null;
    const studentLabel =
      joinBoundedLabels(
        participants.map((person) => person.tutee.englishName),
        ", ",
        200,
      ) || null;

    const location = cohort.online
      ? { online: true, roomName: null }
      : room
        ? { online: false, roomName: safeLabel(room.name, 80) || null }
        : null;

    const isSchoolDay = resolveSchoolCalendarDay(
      cohort.date,
      shared.schoolOverrides,
    ).isSchoolDay;
    const isPaused = hasProgramCalendarRangeOnDate(
      shared.programRanges,
      cohort.date,
      false,
    );
    const tag: WeeklyScheduleItem["tag"] =
      cohort.plan.kind === "EXTRA"
        ? "extra"
        : cohort.rescheduled
          ? "rescheduled"
          : !isSchoolDay || isPaused
            ? "exception"
            : null;

    if (activeTutorId && cohort.plan.tutorId === activeTutorId) {
      items.push({
        id: `cohort:${cohort.id}:tutor`,
        kind: "tutoring",
        role: "tutor",
        date: cohort.date,
        startsAt: cohort.startsAt.toISOString(),
        endsAt: cohort.endsAt.toISOString(),
        title: subjectLabel,
        partnerLabel: studentLabel,
        location,
        tag,
      });
    }
    const activeUnexcusedTuteeIds = new Set(
      activeTuteeIds.filter((id) => scheduledStudentSet.has(id)),
    );
    if (activeUnexcusedTuteeIds.size > 0) {
      // Filter published cohort subjects to only active, non-released assignments
      // owned by this unexcused tutee so sibling/excused/released subjects in a
      // shared group cohort are never disclosed.
      const ownSubjects = filterPlanSubjectsForTutees(
        cohort.plan.assignments,
        activeUnexcusedTuteeIds,
        cohort.plan.continuationMembers,
      );
      const tuteeSubjectLabel =
        joinBoundedLabels(ownSubjects, " / ", 160) || "Tutoring";
      items.push({
        id: `cohort:${cohort.id}:tutee`,
        kind: "tutoring",
        role: "tutee",
        date: cohort.date,
        startsAt: cohort.startsAt.toISOString(),
        endsAt: cohort.endsAt.toISOString(),
        title: tuteeSubjectLabel,
        partnerLabel: tutorName,
        location,
        tag,
      });
    }
  }

  // 2. Unpublished confirmed weekly pairings (Pairing) across next week's 7 dates.
  const pairingOr: Prisma.PairingWhereInput[] = [];
  if (activeTutorId) pairingOr.push({ tutorId: activeTutorId });
  if (activeTuteeIds.length > 0) {
    pairingOr.push({
      tutees: { some: { tuteeId: { in: activeTuteeIds } } },
    });
  }

  const pairingInclude = {
    term: true,
    tutor: { select: { status: true, englishName: true } },
    room: { select: { name: true } },
    tutees: {
      include: {
        tutee: {
          select: { id: true, englishName: true, status: true },
        },
      },
    },
  } satisfies Prisma.PairingInclude;

  const matchedPairings =
    pairingOr.length > 0
      ? await client.pairing.findMany({
          where: {
            ...(shared.supersededIds.length > 0
              ? { id: { notIn: shared.supersededIds } }
              : {}),
            scheduleConfirmed: true,
            term: { active: true },
            tutor: { status: "ACTIVE" },
            OR: pairingOr,
          },
          orderBy: { id: "asc" },
          include: pairingInclude,
        })
      : [];

  // Pull complete group siblings so group-level uniformity checks and combined
  // tutor labels match `event-reminders.ts` identically.
  const groupIds = [
    ...new Set(
      matchedPairings
        .map((row) => row.groupId)
        .filter((id): id is string => typeof id === "string"),
    ),
  ];
  const groupSiblings =
    groupIds.length > 0
      ? await client.pairing.findMany({
          where: {
            groupId: { in: groupIds },
            ...(shared.supersededIds.length > 0
              ? { id: { notIn: shared.supersededIds } }
              : {}),
          },
          orderBy: { id: "asc" },
          include: pairingInclude,
        })
      : [];

  const pairingsByUnit = new Map<
    string,
    Prisma.PairingGetPayload<{ include: typeof pairingInclude }>[]
  >();
  for (const row of matchedPairings) {
    if (!row.groupId) {
      pairingsByUnit.set(`single:${row.id}`, [row]);
    }
  }
  for (const groupId of groupIds) {
    const members = groupSiblings.filter((row) => row.groupId === groupId);
    if (members.length > 0) {
      pairingsByUnit.set(`group:${groupId}`, members);
    }
  }

  for (const [unitKey, unitPairings] of pairingsByUnit) {
    const first = unitPairings[0]!;
    const uniform = unitPairings.every(
      (row) =>
        row.scheduleConfirmed &&
        row.term.active &&
        row.tutor.status === "ACTIVE" &&
        row.tutorId === first.tutorId &&
        row.termId === first.termId &&
        row.dayOfWeek === first.dayOfWeek &&
        row.startMin === first.startMin &&
        row.endMin === first.endMin,
    );
    if (!uniform) continue;
    if (
      !Number.isInteger(first.startMin) ||
      first.startMin < 0 ||
      first.startMin >= 1440 ||
      !Number.isInteger(first.endMin) ||
      first.endMin <= first.startMin ||
      first.endMin > 1440
    ) {
      continue;
    }

    const students = [
      ...new Set(
        unitPairings.flatMap((row) =>
          row.tutees
            .filter((item) => item.tutee.status === "ACTIVE")
            .map((item) => item.tuteeId),
        ),
      ),
    ].sort();
    if (!students.length) continue;

    const evidenceIds = await pairingEvidenceIds(
      client,
      unitPairings.map((row) => row.id),
    );
    const unitPairingIds = unitPairings.map((row) => row.id);

    for (const date of shared.weekDates) {
      // Honor post-cutoff recurring edits whose new weekday takes effect on a later Monday.
      if (
        unitPairings.some(
          (row) => row.scheduleEffectiveFrom && date < row.scheduleEffectiveFrom,
        )
      ) {
        continue;
      }

      const resolvedDay = resolveSchoolCalendarDay(date, shared.schoolOverrides);
      if (
        !resolvedDay.isSchoolDay ||
        resolvedDay.effectiveTimetableWeekday !== first.dayOfWeek
      ) {
        continue;
      }
      if (hasProgramCalendarRangeOnDate(shared.programRanges, date, false)) {
        continue;
      }

      let startsAt: Date;
      let endsAt: Date;
      try {
        startsAt = parseProgramDateTime(
          formatClockInput(date, first.startMin),
          timeZone,
        );
        endsAt =
          first.endMin === 1440
            ? programDayStart(addWeeklyScheduleDays(date, 1), timeZone)
            : parseProgramDateTime(
                formatClockInput(date, first.endMin),
                timeZone,
              );
      } catch {
        continue;
      }
      if (endsAt <= startsAt) continue;

      if (
        sessionRefreshSuppressed(
          { startsAt, endsAt },
          shared.refreshSchedules.get(first.termId),
          shared.now,
        )
      ) {
        continue;
      }

      if (
        unitPairings.some((row) => {
          const startKey = termDateKey(row.term.startDate);
          const endKey = termDateKey(row.term.endDate);
          return (
            (startKey !== null && date < startKey) ||
            (endKey !== null && date > endKey)
          );
        })
      ) {
        continue;
      }

      // Any regular publication owns the original occurrence, even if cancelled/moved.
      const publishedRegularCount = await client.sessionPlan.count({
        where: {
          originalDate: date,
          kind: "REGULAR",
          assignments: {
            some: { pairingId: { in: evidenceIds } },
          },
        },
      });
      if (publishedRegularCount > 0) continue;

      const dayStart = new Date(`${date}T00:00:00Z`);
      const suppressedByAttendance = await client.session.count({
        where: {
          pairingId: { in: unitPairingIds },
          tutorId: first.tutorId,
          date: {
            gte: dayStart,
            lt: new Date(dayStart.getTime() + 86_400_000),
          },
          AND: [
            {
              OR: [
                {
                  startMin: { lt: first.endMin },
                  endMin: { gt: first.startMin },
                },
                { startMin: 0, endMin: 0 },
              ],
            },
            {
              OR: [
                { tutorStatus: { in: ["TUTOR_ABSENT", "RESCHEDULED"] } },
                {
                  tutees: {
                    some: {
                      tuteeId: { in: students },
                      status: { in: ["EXCUSED_ABSENT", "UNEXCUSED_ABSENT"] },
                    },
                  },
                },
              ],
            },
          ],
        },
      });
      if (suppressedByAttendance > 0) continue;

      const subjectLabel =
        joinBoundedLabels(
          unitPairings.map((row) => row.subject),
          " / ",
          160,
        ) || "Tutoring";
      const tutorName = safeLabel(first.tutor.englishName, 80) || null;
      const location = first.room
        ? { online: false, roomName: safeLabel(first.room.name, 80) || null }
        : null;

      if (activeTutorId && first.tutorId === activeTutorId) {
        const studentLabel =
          joinBoundedLabels(
            unitPairings.flatMap((row) =>
              row.tutees
                .filter((item) => students.includes(item.tuteeId))
                .map((item) => item.tutee.englishName),
            ),
            ", ",
            200,
          ) || null;
        items.push({
          id: `pairing:${unitKey}:${date}:tutor`,
          kind: "tutoring",
          role: "tutor",
          date,
          startsAt: startsAt.toISOString(),
          endsAt: endsAt.toISOString(),
          title: subjectLabel,
          partnerLabel: studentLabel,
          location,
          tag: null,
        });
      }

      const matchingTuteePairings = unitPairings.filter((row) =>
        row.tutees.some(
          (item) =>
            item.tutee.status === "ACTIVE" &&
            activeTuteeIdSet.has(item.tuteeId),
        ),
      );
      if (matchingTuteePairings.length > 0) {
        const tuteeSubjectLabel =
          joinBoundedLabels(
            matchingTuteePairings.map((row) => row.subject),
            " / ",
            160,
          ) || "Tutoring";
        items.push({
          id: `pairing:${unitKey}:${date}:tutee`,
          kind: "tutoring",
          role: "tutee",
          date,
          startsAt: startsAt.toISOString(),
          endsAt: endsAt.toISOString(),
          title: tuteeSubjectLabel,
          partnerLabel: tutorName,
          location,
          tag: null,
        });
      }
    }
  }

  // 3. Tutor-only Meetings & Interviews for next week.
  if (activeTutorId && shared.features.MEETINGS) {
    const meetings = await client.tutorMeeting.findMany({
      where: {
        date: { gte: shared.weekStartsAt, lt: shared.weekEndsBefore },
        attendances: {
          none: { tutorId: activeTutorId, status: "EXCUSED_ABSENT" },
        },
      },
      select: { id: true, title: true, date: true },
      orderBy: [{ date: "asc" }, { id: "asc" }],
    });
    for (const meeting of meetings) {
      items.push({
        id: `meeting:${meeting.id}`,
        kind: "meeting",
        role: "tutor",
        date: programDateKey(meeting.date, timeZone),
        startsAt: meeting.date.toISOString(),
        endsAt: null,
        title: safeLabel(meeting.title, 160) || "Tutor Meeting",
        partnerLabel: null,
        location: null,
        tag: null,
      });
    }
  }

  if (activeTutorId && shared.features.INTERVIEWS) {
    const interviews = await client.tutorApplication.findMany({
      where: {
        status: "INTERVIEW",
        invalidatedAt: null,
        interviewCompletedAt: null,
        interviewAt: { gte: shared.weekStartsAt, lt: shared.weekEndsBefore },
        OR: [
          { requestedTutorId: activeTutorId },
          { interviewers: { some: { tutorId: activeTutorId } } },
        ],
      },
      select: { id: true, name: true, interviewAt: true },
      orderBy: [{ interviewAt: "asc" }, { id: "asc" }],
    });
    for (const interview of interviews) {
      if (!interview.interviewAt) continue;
      items.push({
        id: `interview:${interview.id}`,
        kind: "interview",
        role: "tutor",
        date: programDateKey(interview.interviewAt, timeZone),
        startsAt: interview.interviewAt.toISOString(),
        endsAt: null,
        title: safeLabel(interview.name, 160) || "Tutor Interview",
        partnerLabel: null,
        location: null,
        tag: null,
      });
    }
  }

  // Never send an empty weekly schedule digest.
  if (items.length === 0) return null;

  // 4. Pending reschedule requests / suggestions touching next week.
  const pendingRescheduleCount = await countPendingReschedules(
    client,
    user.id,
    activeTutorId,
    activeTuteeIds,
    execPlanIds,
    weekStartDate,
    weekEndDate,
    shared.refreshSchedules,
    shared.now,
  );

  items.sort(
    (a, b) =>
      a.startsAt.localeCompare(b.startsAt) ||
      a.kind.localeCompare(b.kind) ||
      a.title.localeCompare(b.title) ||
      a.id.localeCompare(b.id),
  );

  const boundedItems = items.slice(0, WEEKLY_SCHEDULE_MAX_ITEMS);
  const truncatedCount = Math.max(0, items.length - boundedItems.length);
  const roleScope = resolveWeeklyScheduleRoleScope(boundedItems);
  const destination = weeklyScheduleDestination(roleScope);
  const calendarNotices = shared.calendarNotices;

  return {
    userId: user.id,
    recipients,
    locale: normalizeEmailLocale(user.emailLocale),
    roleScope,
    destination,
    items: boundedItems,
    truncatedCount,
    calendarNotices,
    pendingRescheduleCount,
    fingerprint: hash([
      "weekly_schedule",
      weekStartDate,
      weekEndDate,
      user.id,
      roleScope,
      destination,
      boundedItems,
      truncatedCount,
      calendarNotices,
      pendingRescheduleCount,
    ]),
  };
}

/**
 * Evaluate next week's live schedule for a single user (used during pre-SMTP
 * admission revalidation).
 */
export async function evaluateWeeklyScheduleForUser(
  client: DomainDb,
  userId: string,
  window: WeeklyScheduleWindow,
  notificationLocks: unknown,
  cohortReadOptions: CohortReadOptions = { readOnly: true },
  now = new Date(),
): Promise<EvaluatedWeeklySchedule | null> {
  const [user, shared] = await Promise.all([
    client.user.findFirst({
      where: { AND: [{ id: userId }, accountWhere(notificationLocks)] },
      include: accountInclude,
    }),
    loadSharedWeekContext(client, window, notificationLocks, now),
  ]);
  if (!user) return null;
  return evaluateUserWeeklySchedule(client, user, shared, cohortReadOptions);
}

/**
 * Sweep active opted-in (or lock-required) tutors and tutees every Sunday at
 * 16:00 (within the bounded 60-minute program-local window) and enqueue at most
 * one weekly schedule digest per verified recipient address.
 */
export async function queueWeeklyScheduleReminders(
  client: DomainDb = db,
  now = new Date(),
): Promise<number> {
  const settings = await client.programSettings.findUnique({
    where: { id: "program" },
  });
  if (!settings?.emailNotificationsEnabled) return 0;

  const window = currentWeeklyScheduleWindow(now, settings.timeZone);
  if (!window) return 0;

  if (typeof client.user?.findMany !== "function") return 0;

  const shared = await loadSharedWeekContext(
    client,
    window,
    settings.notificationLocks,
    now,
  );

  let cursor: string | undefined;
  let queued = 0;

  do {
    const users = await client.user.findMany({
      where: {
        AND: [
          accountWhere(settings.notificationLocks),
          {
            OR: [
              { tutorAccessRevoked: false, tutor: { status: "ACTIVE" } },
              { tuteeMember: true },
            ],
          },
        ],
      },
      include: accountInclude,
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

    if (pageDeliveries.length > 0) {
      const createdCount = (
        await client.emailDelivery.createMany({
          data: pageDeliveries,
          skipDuplicates: true,
        })
      ).count;
      queued += createdCount;

      if (createdCount < pageDeliveries.length) {
        // Refresh only unsent, unleased PENDING snapshots whose schedule changed
        // within the Sunday window; never mutate SENT, SKIPPED, FAILED, or leased rows.
        let toRefresh = pageDeliveries;
        if (typeof client.emailDelivery.findMany === "function") {
          const existingPending = await client.emailDelivery.findMany({
            where: {
              reminderKey: {
                in: pageDeliveries.map((delivery) => delivery.reminderKey),
              },
              status: "PENDING",
              leaseUntil: null,
              attemptStartedAt: null,
            },
            select: { reminderKey: true, context: true },
          });
          const staleKeys = new Set<string>();
          const desiredByKey = new Map(
            pageDeliveries.map((delivery) => [
              delivery.reminderKey,
              delivery.context.fingerprint,
            ]),
          );
          for (const row of existingPending) {
            if (!row.reminderKey) continue;
            const parsed = parseWeeklyScheduleContext(row.context);
            if (parsed?.fingerprint !== desiredByKey.get(row.reminderKey)) {
              staleKeys.add(row.reminderKey);
            }
          }
          toRefresh = staleKeys.size
            ? pageDeliveries.filter((delivery) =>
                staleKeys.has(delivery.reminderKey),
              )
            : [];
        }
        for (const delivery of toRefresh) {
          await client.emailDelivery.updateMany({
            where: {
              reminderKey: delivery.reminderKey,
              status: "PENDING",
              leaseUntil: null,
              attemptStartedAt: null,
            },
            data: {
              context: delivery.context,
              destination: delivery.destination,
              availableAt: now,
            },
          });
        }
      }
    }

    cursor = users.length === PAGE_SIZE ? users.at(-1)!.id : undefined;
  } while (cursor);

  return queued;
}

async function trySharedProtocol(tx: TransactionDb, key: string) {
  const [result] = await tx.$queryRaw<Array<{ locked: boolean }>>`
    SELECT pg_try_advisory_xact_lock_shared(hashtextextended(${key}, 0)) AS locked`;
  if (!result?.locked) throw new ReminderSourceBusy();
}

const weeklyScheduleIdentityGuard: RecoveryGenericDeliveryGuard = {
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

export type WeeklyScheduleAdmissionOutcome = {
  terminal?: boolean;
  deferred?: boolean;
};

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
  return inTransaction(database, async (tx) => {
    await tx.$executeRaw`SAVEPOINT weekly_schedule_admission_scope`;
    try {
      const [previous] = await tx.$queryRaw<Array<{ timeout: string }>>`
        SELECT current_setting('lock_timeout') AS timeout`;
      await tx.$executeRaw`SET LOCAL lock_timeout = '250ms'`;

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
          ...weeklyScheduleIdentityGuard,
          async withheld(client, row) {
            const isWithheld = await weeklyScheduleIdentityGuard.withheld(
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
            await trySharedProtocol(client, "program:period");
            await trySharedProtocol(client, "identity:username-namespace");
            await trySharedProtocol(client, "email-notifications-setting");
            await client.$queryRaw`SELECT id FROM "ProgramSettings" WHERE id='program' FOR SHARE NOWAIT`;
            await client.$queryRaw`SELECT key FROM "ProgramFeature" WHERE key IN ('MEETINGS','INTERVIEWS') ORDER BY key FOR SHARE NOWAIT`;
            await client.$queryRaw`SELECT id FROM "User" WHERE id=${row.userId} FOR SHARE NOWAIT`;
            await client.$queryRaw`SELECT email FROM "AccountEmail" WHERE "userId"=${row.userId} ORDER BY email FOR SHARE NOWAIT`;
            await client.$queryRaw`SELECT "userId" FROM "SchoolDeparture" WHERE "userId"=${row.userId} FOR SHARE NOWAIT`;
            const account = await client.user.findUnique({
              where: { id: row.userId },
              select: { tutorId: true },
            });
            if (account?.tutorId) {
              await client.$queryRaw`SELECT id FROM "Tutor" WHERE id=${account.tutorId} FOR SHARE NOWAIT`;
            }
            await trySharedProtocol(client, "planned-room-schedule");
            await trySharedProtocol(client, "session-planning");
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
      );

      await tx.$queryRaw`SELECT set_config('lock_timeout', ${previous?.timeout ?? "0"}, true)`;
      await tx.$executeRaw`RELEASE SAVEPOINT weekly_schedule_admission_scope`;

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
    } catch (error) {
      await tx.$executeRaw`ROLLBACK TO SAVEPOINT weekly_schedule_admission_scope`;
      await tx.$executeRaw`RELEASE SAVEPOINT weekly_schedule_admission_scope`;
      if (!isReminderSourceBusy(error)) throw error;
      if (outcome) outcome.deferred = true;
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
    weeklyScheduleIdentityGuard,
  );
}
