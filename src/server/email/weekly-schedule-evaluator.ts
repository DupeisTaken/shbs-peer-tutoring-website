import { createHash } from "node:crypto";
import type { Prisma } from "../../../generated/prisma";
import { normalizeEmailLocale, type EmailLocale } from "~/lib/email-locale";
import { termDateKey } from "~/lib/period-end-date";
import {
  parseProgramDateTime,
  programDateKey,
  programDayStart,
} from "~/lib/program-time";
import {
  resolveSchoolCalendarDay,
  type SchoolCalendarOverride,
} from "~/lib/school-calendar";
import { assignmentRoster } from "~/lib/session-planning";
import { filterPlanSubjectsForTutees } from "~/lib/tutee-excuse";
import {
  pairingEvidenceIds,
  supersededPairingIds,
} from "~/server/participant-execution";
import { getFeatures } from "~/server/program/features";
import { readCurrentSessionReminderCohort } from "~/server/session-planning";
import {
  readSessionRefreshSchedules,
  sessionRefreshSuppressed,
  type SessionRefreshSchedule,
} from "~/server/session-planning/refresh-boundary";
import type { DomainDb } from "~/server/transactions";
import {
  canUseTuteeReminderRole,
  eligibleReminderAddresses,
  isDatedCohortSuppressedByAttendance,
  isRecurringPairingSuppressedByAttendance,
  reminderAccountWhere,
  resolveActiveCohortParticipants,
} from "./schedule-occurrence-helpers";
import {
  WEEKLY_SCHEDULE_MAX_ITEMS,
  addWeeklyScheduleDays,
  resolveWeeklyScheduleRoleScope,
  weeklyScheduleDestination,
  weeklyScheduleIsoWeekday,
  type WeeklyScheduleCalendarNotice,
  type WeeklyScheduleItem,
  type WeeklyScheduleRoleScope,
  type WeeklyScheduleWindow,
} from "./weekly-schedule-reminder";
import { countPendingReschedules } from "./weekly-schedule-reschedules";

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

export const weeklyScheduleAccountInclude = {
  emails: true,
  notificationPreferences: { where: { category: "reminders" } },
  schoolDeparture: true,
  tutor: { select: { id: true, status: true } },
  student: { select: { id: true, status: true } },
} satisfies Prisma.UserInclude;

export type WeeklyScheduleAccount = Omit<
  Prisma.UserGetPayload<{ include: typeof weeklyScheduleAccountInclude }>,
  "passwordHash"
>;

type ProgramCalendarRange = {
  date: string;
  endDate: string;
  schedulingEffect: string;
};

export type SharedWeekContext = {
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

export type CohortReadOptions = {
  readOnly?: boolean;
  prelockedUsers?: boolean;
  skipIsolationUpgrade?: boolean;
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

export async function loadSharedWeekContext(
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

export async function evaluateUserWeeklySchedule(
  client: DomainDb,
  user: WeeklyScheduleAccount,
  shared: SharedWeekContext,
  cohortReadOptions: CohortReadOptions = { readOnly: true },
): Promise<EvaluatedWeeklySchedule | null> {
  const recipients = eligibleReminderAddresses(user, shared.notificationLocks);
  if (!recipients.length) return null;

  const activeTutorId =
    user.tutorId && !user.tutorAccessRevoked && user.tutor?.status === "ACTIVE"
      ? user.tutorId
      : null;

  const activeTuteeIdSet = new Set<string>();
  const canUseTuteeRole = await canUseTuteeReminderRole(client, user);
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

    const resolvedParticipants = await resolveActiveCohortParticipants(
      client,
      cohort,
      { excludeTutoringPauseSuppressed: true },
    );
    if (!resolvedParticipants) continue;

    const {
      scheduledParticipants,
      participants,
      students,
      attendanceTuteeIds,
    } = resolvedParticipants;
    const allScheduledStudentSet = new Set(
      scheduledParticipants.map(({ person }) => person.tuteeId),
    );
    const assignmentCoversTutees = (
      row: (typeof cohort.plan.assignments)[number],
      targetIds: ReadonlySet<string>,
    ) =>
      assignmentRoster(cohort.plan, row, cohort.startsAt).some((id) =>
        targetIds.has(id),
      );
    const scheduledStudentSet = new Set(students);
    const assignments = cohort.plan.assignments.filter((row) =>
      assignmentCoversTutees(row, scheduledStudentSet),
    );
    if (!assignments.length) continue;

    const allScheduledPairingIds = cohort.plan.assignments
      .filter((row) => assignmentCoversTutees(row, allScheduledStudentSet))
      .map((row) => row.pairingId);
    if (
      await isDatedCohortSuppressedByAttendance(client, {
        cohortId: cohort.id,
        date: cohort.date,
        startMin: cohort.startMin,
        endMin: cohort.endMin,
        allScheduledPairingIds,
        attendanceTuteeIds,
      })
    ) {
      continue;
    }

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
          (row) =>
            row.scheduleEffectiveFrom && date < row.scheduleEffectiveFrom,
        )
      ) {
        continue;
      }

      const resolvedDay = resolveSchoolCalendarDay(
        date,
        shared.schoolOverrides,
      );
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

      if (
        await isRecurringPairingSuppressedByAttendance(client, {
          pairingIds: unitPairingIds,
          tutorId: first.tutorId,
          date,
          startMin: first.startMin,
          endMin: first.endMin,
          studentIds: students,
        })
      ) {
        continue;
      }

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
      where: {
        AND: [{ id: userId }, reminderAccountWhere(notificationLocks)],
      },
      include: weeklyScheduleAccountInclude,
    }),
    loadSharedWeekContext(client, window, notificationLocks, now),
  ]);
  if (!user) return null;
  return evaluateUserWeeklySchedule(client, user, shared, cohortReadOptions);
}
