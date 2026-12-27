import { createHash } from "node:crypto";
import { z } from "zod";
import type { Prisma } from "../../../generated/prisma";
import { termDateKey } from "~/lib/period-end-date";
import {
  parseProgramDateTime,
  programDateKey,
  programDateTimeInput,
  programDayStart,
} from "~/lib/program-time";
import { resolveSchoolCalendarDay } from "~/lib/school-calendar";
import { assignmentRoster } from "~/lib/session-planning";
import {
  filterPlanSubjectsForTutees,
  shiftCalendarDateKey,
} from "~/lib/tutee-excuse";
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
  isDatedCohortSuppressedByAttendance,
  isRecurringPairingSuppressedByAttendance,
  resolveActiveCohortParticipants,
} from "./schedule-occurrence-helpers";

export const REMINDER_LEADS = [1440, 60] as const;
export const REMINDER_LATE_MS = 10 * 60_000;

const kinds = [
  "interview",
  "meeting",
  "tutoring",
  "tutoring_group",
  "tutoring_cohort",
] as const;
export type EventReminderKind = (typeof kinds)[number];

export const eventReminderContextSchema = z.object({
  kind: z.enum(kinds),
  sourceId: z.string().min(1),
  startsAt: z.iso.datetime(),
  timeZone: z.string(),
  leadMinutes: z.union([z.literal(1440), z.literal(60)]),
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  recurrence: z
    .object({
      kind: z.enum(["tutoring", "tutoring_group"]),
      sourceId: z.string().min(1),
    })
    .optional(),
  emailDetail: z.object({
    en: z.string().min(1).max(1000),
    zh: z.string().min(1).max(1000),
  }),
});
export type EventReminderContext = z.infer<typeof eventReminderContextSchema>;

/** Only immutable, validated source selectors may choose admission locks. */
export function eventReminderSource(context: unknown) {
  const result = eventReminderContextSchema.safeParse(context);
  return result.success ? result.data : null;
}

const hash = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
const safeLabel = (value: string) =>
  value.replace(/\s+/g, " ").trim().slice(0, 160);

export const eventForReminderKind = (kind: EventReminderKind) =>
  kind === "interview"
    ? "interview_upcoming"
    : kind === "meeting"
      ? "meeting_upcoming"
      : "tutoring_upcoming";

/** A missed threshold gets a short bounded grace period, never a catch-up burst. */
export function reminderIsDue(startsAt: Date, leadMinutes: number, now: Date) {
  const due = startsAt.getTime() - leadMinutes * 60_000;
  return (
    startsAt > now &&
    now.getTime() >= due &&
    now.getTime() <= due + REMINDER_LATE_MS
  );
}

export function reminderKey(
  context: Pick<
    EventReminderContext,
    "kind" | "sourceId" | "startsAt" | "leadMinutes" | "recurrence"
  >,
  userId: string,
  recipient: string,
) {
  // The same occurrence remains one reminder even if unrelated metadata changes.
  return hash([
    context.recurrence?.kind ?? context.kind,
    context.recurrence?.sourceId ?? context.sourceId,
    context.startsAt,
    context.leadMinutes,
    userId,
    recipient,
  ]);
}

export const eventReminderAccountInclude = {
  emails: true,
  notificationPreferences: { where: { category: "reminders" } },
  schoolDeparture: true,
  tutor: { select: { status: true } },
} satisfies Prisma.UserInclude;

export type EventReminderAccount = Omit<
  Prisma.UserGetPayload<{ include: typeof eventReminderAccountInclude }>,
  "passwordHash"
>;

const activeTutor = {
  tutorAccessRevoked: false,
  tutor: { status: "ACTIVE" },
} satisfies Prisma.UserWhereInput;

export type ResolvedReminderRecipient = {
  role: "tutor" | "tutee" | "other";
  fingerprint: string;
  label: { en: string; zh: string };
  destination:
    | "/student?view=schedule#sessions"
    | "/schedule#sessions"
    | "/schedule#tutor-interviews"
    | "/schedule#tutor-meetings"
    | "/dashboard#qualification-requests";
};

/** Route interview reminders to the destination the recipient can actually open:
 * assigned panelists open the interview panel schedule; non-panel qualification
 * applicants open their qualification requests card. */
export function interviewReminderDestination(
  panelTutorIds: ReadonlySet<string>,
  requestedTutorId: string | null | undefined,
  recipientTutorId: string | null | undefined,
): "/schedule#tutor-interviews" | "/dashboard#qualification-requests" | null {
  if (!recipientTutorId) return null;
  if (panelTutorIds.has(recipientTutorId)) return "/schedule#tutor-interviews";
  if (requestedTutorId && recipientTutorId === requestedTutorId) {
    return "/dashboard#qualification-requests";
  }
  return null;
}

export type ReminderOccurrence = {
  userWhere: Prisma.UserWhereInput;
  recurrence?: EventReminderContext["recurrence"];
  resolveRecipient: (
    client: DomainDb,
    user: EventReminderAccount,
  ) => Promise<ResolvedReminderRecipient | null>;
};

export type PreloadedReminderCohort = NonNullable<
  Awaited<ReturnType<typeof readCurrentSessionReminderCohort>>
>;

function isActiveOccurrenceTutor(
  tutorId: string | undefined,
  user: EventReminderAccount,
) {
  return Boolean(
    tutorId &&
      user.tutorId === tutorId &&
      !user.tutorAccessRevoked &&
      user.tutor?.status === "ACTIVE",
  );
}

function formatSubjectLabel(rawSubjects: readonly string[]) {
  const subjects = [
    ...new Set(
      rawSubjects
        .map((subject) => safeLabel(subject).slice(0, 80))
        .filter(Boolean),
    ),
  ];
  if (!subjects.length) {
    return { en: "Tutoring", zh: "辅导" };
  }
  const joined =
    subjects.slice(0, 3).join(" / ") +
    (subjects.length > 3 ? ` (+${subjects.length - 3})` : "");
  return { en: joined, zh: joined };
}

export function formatReminderDetail(
  kind: EventReminderKind,
  label: { en: string; zh: string },
  leadMinutes: number,
) {
  const lead =
    leadMinutes === 1440
      ? { en: "24-hour reminder", zh: "提前 24 小时提醒" }
      : { en: "1-hour reminder", zh: "提前 1 小时提醒" };
  const type =
    kind === "interview"
      ? { en: "Interview", zh: "面试" }
      : kind === "meeting"
        ? { en: "Meeting", zh: "会议" }
        : { en: "Tutoring", zh: "辅导" };
  return {
    en: `${lead.en}: ${type.en} — ${label.en}.`,
    zh: `${lead.zh}：${type.zh} — ${label.zh}。`,
  };
}

export async function loadRefreshSchedules(
  client: DomainDb,
): Promise<ReadonlyMap<string, SessionRefreshSchedule>> {
  if (typeof client.scheduledProgramRefresh?.findMany !== "function") {
    return new Map();
  }
  return readSessionRefreshSchedules(client);
}

export async function resolveSchoolDay(client: DomainDb, date: string) {
  const override = await client.schoolCalendarDay.findUnique({
    where: { date },
  });
  return resolveSchoolCalendarDay(
    date,
    override ? [{ ...override, date }] : [],
  );
}

async function tutoringAllowed(
  client: DomainDb,
  startsAt: Date,
  timeZone: string,
  dated = false,
) {
  const date = programDateKey(startsAt, timeZone);
  if (!dated && !(await resolveSchoolDay(client, date)).isSchoolDay) {
    return false;
  }
  // Dated commitments already pass the exact affirmative exception gate. Legacy
  // recurrence has no consent evidence and stays suppressed by any active range.
  return !(await client.programCalendarDay.count({
    where: {
      active: true,
      date: { lte: date },
      endDate: { gte: date },
      ...(dated ? { schedulingEffect: "NOTICE" } : {}),
    },
  }));
}

async function datedOccurrence(
  client: DomainDb,
  sourceId: string,
  startsAt: Date,
  timeZone: string,
  readOnly = false,
  preloadedCohort?: PreloadedReminderCohort | null,
): Promise<ReminderOccurrence | null> {
  const cohort =
    preloadedCohort?.id === sourceId
      ? preloadedCohort
      : await readCurrentSessionReminderCohort(
          client,
          sourceId,
          readOnly ? { readOnly: true } : undefined,
        );
  if (
    cohort?.startsAt.getTime() !== startsAt.getTime() ||
    cohort.plan.timeZone !== timeZone
  ) {
    return null;
  }

  const resolvedParticipants = await resolveActiveCohortParticipants(
    client,
    cohort,
  );
  if (!resolvedParticipants) return null;

  const { scheduledParticipants, participants, students, attendanceTuteeIds } =
    resolvedParticipants;
  const assignmentsForTutees = (targetIds: readonly string[]) => {
    const targetSet = new Set(targetIds);
    return cohort.plan.assignments.filter((row) =>
      assignmentRoster(cohort.plan, row, cohort.startsAt).some((id) =>
        targetSet.has(id),
      ),
    );
  };
  const allScheduledPairingIds = assignmentsForTutees(
    scheduledParticipants.map(({ person }) => person.tuteeId),
  ).map((row) => row.pairingId);
  const assignments = assignmentsForTutees(students);
  if (!assignments.length) return null;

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
    return null;
  }

  const owners = await client.studentProfileOwnership.findMany({
    where: { tuteeId: { in: students } },
    select: { userId: true, tuteeId: true },
  });
  const studentSet = new Set(students);
  const ownedTuteesByUserId = new Map<string, Set<string>>();
  for (const owner of owners) {
    if (typeof owner.tuteeId !== "string" || !studentSet.has(owner.tuteeId)) {
      continue;
    }
    let bucket = ownedTuteesByUserId.get(owner.userId);
    if (!bucket) {
      bucket = new Set();
      ownedTuteesByUserId.set(owner.userId, bucket);
    }
    bucket.add(owner.tuteeId);
  }
  const room = cohort.roomId
    ? await client.room.findUnique({
        where: { id: cohort.roomId },
        select: { name: true },
      })
    : null;
  const tutorSubjects = filterPlanSubjectsForTutees(
    cohort.plan.assignments,
    students,
    cohort.plan.continuationMembers,
    cohort.startsAt,
  );
  const tutorSubjectLabel = formatSubjectLabel(tutorSubjects);
  const tutorName = safeLabel(cohort.plan.tutor.englishName).slice(0, 80);
  const location = cohort.online
    ? { en: " · Online", zh: "；线上" }
    : room
      ? {
          en: ` · Room ${safeLabel(room.name).slice(0, 80)}`,
          zh: `；教室 ${safeLabel(room.name).slice(0, 80)}`,
        }
      : { en: "", zh: "" };
  const studentLabel =
    participants
      .slice(0, 3)
      .map((person) => safeLabel(person.tutee.englishName).slice(0, 80))
      .join(", ") +
    (participants.length > 3 ? ` (+${participants.length - 3})` : "");
  const tutorDetail = {
    en: `${tutorSubjectLabel.en} with ${studentLabel}${location.en}`,
    zh: `${tutorSubjectLabel.zh}（学习伙伴：${studentLabel}${location.zh}）`,
  };
  // A publication at the same weekly instant inherits its receipt identity. It
  // cannot resend already accepted mail, or race the last legacy source sweep.
  let recurrence: EventReminderContext["recurrence"];
  if (
    cohort.plan.kind === "REGULAR" &&
    cohort.plan.originalDate === cohort.date
  ) {
    const sources = await client.pairing.findMany({
      where: { id: { in: allScheduledPairingIds } },
      orderBy: { id: "asc" },
    });
    const first = sources[0];
    if (
      first &&
      sources.every(
        (row) =>
          row.startMin === cohort.startMin && row.groupId === first.groupId,
      ) &&
      (sources.length === 1 || first.groupId)
    ) {
      recurrence = {
        kind: first.groupId ? "tutoring_group" : "tutoring",
        sourceId: first.groupId ?? first.id,
      };
    }
  }
  const tutorFingerprint = hash([
    "tutoring_cohort",
    "tutor",
    sourceId,
    startsAt.toISOString(),
    timeZone,
    cohort.version,
    cohort.endsAt.toISOString(),
    cohort.roomId,
    cohort.online,
    students,
    tutorDetail,
    recurrence,
  ]);
  return {
    recurrence,
    userWhere: {
      OR: [
        { ...activeTutor, tutorId: cohort.plan.tutorId },
        {
          tuteeMember: true,
          OR: [
            { studentId: { in: students } },
            { id: { in: owners.map((owner) => owner.userId) } },
          ],
        },
      ],
    },
    resolveRecipient: async (dbClient, user) => {
      if (isActiveOccurrenceTutor(cohort.plan.tutorId, user)) {
        return {
          role: "tutor",
          fingerprint: tutorFingerprint,
          label: tutorDetail,
          destination: "/schedule#sessions",
        };
      }
      if (!(await canUseTuteeReminderRole(dbClient, user))) return null;
      const recipientTuteeIdSet = new Set<string>(
        ownedTuteesByUserId.get(user.id) ?? [],
      );
      if (user.studentId && studentSet.has(user.studentId)) {
        recipientTuteeIdSet.add(user.studentId);
      }
      const recipientTuteeIds = [...recipientTuteeIdSet].sort();
      if (!recipientTuteeIds.length) return null;
      if (!assignmentsForTutees(recipientTuteeIds).length) return null;
      const ownSubjects = filterPlanSubjectsForTutees(
        cohort.plan.assignments,
        recipientTuteeIds,
        cohort.plan.continuationMembers,
        cohort.startsAt,
      );
      const ownSubjectLabel = formatSubjectLabel(ownSubjects);
      const tuteeLabel = {
        en: `${ownSubjectLabel.en} with ${tutorName}${location.en}`,
        zh: `${ownSubjectLabel.zh}（辅导伙伴：${tutorName}${location.zh}）`,
      };
      // Scope tutee fingerprint strictly to this recipient's own active profiles,
      // subjects, and cohort timing/location so a sibling tutee's excuse/subject
      // change (including cohort.version bumps from sibling excuses) never refreshes
      // or discloses sibling details.
      const tuteeFingerprint = hash([
        "tutoring_cohort",
        "tutee",
        sourceId,
        startsAt.toISOString(),
        timeZone,
        cohort.endsAt.toISOString(),
        cohort.roomId,
        cohort.online,
        cohort.plan.tutorId,
        recipientTuteeIds,
        tuteeLabel,
        recurrence,
      ]);
      return {
        role: "tutee",
        fingerprint: tuteeFingerprint,
        label: tuteeLabel,
        destination: "/student?view=schedule#sessions",
      };
    },
  };
}

/** Derive a future occurrence from current authoritative records, never Session
 * attendance. This same resolver runs before queuing and immediately before mail. */
export async function resolveReminderOccurrence(
  client: DomainDb,
  kind: EventReminderKind,
  sourceId: string,
  startsAt: Date,
  timeZone: string,
  readOnly = false,
  preloadedCohort?: PreloadedReminderCohort | null,
  now = new Date(),
  refreshSchedules?: ReadonlyMap<string, SessionRefreshSchedule>,
): Promise<ReminderOccurrence | null> {
  if (kind === "interview" || kind === "meeting") {
    const features = await getFeatures(client);
    if (!(kind === "interview" ? features.INTERVIEWS : features.MEETINGS))
      return null;
  }
  if (kind === "interview") {
    const row = await client.tutorApplication.findUnique({
      where: { id: sourceId },
      select: {
        id: true,
        name: true,
        status: true,
        interviewAt: true,
        invalidatedAt: true,
        interviewCompletedAt: true,
        requestedTutorId: true,
        interviewers: { select: { tutorId: true } },
      },
    });
    if (
      row?.status !== "INTERVIEW" ||
      row.invalidatedAt ||
      row.interviewCompletedAt ||
      row.interviewAt?.getTime() !== startsAt.getTime()
    )
      return null;
    const panelTutorIds = new Set(
      row.interviewers.map((item) => item.tutorId),
    );
    const tutors = [
      ...new Set([
        ...panelTutorIds,
        ...(row.requestedTutorId ? [row.requestedTutorId] : []),
      ]),
    ].sort();
    const interviewLabel = safeLabel(row.name);
    return {
      userWhere: { ...activeTutor, tutorId: { in: tutors } },
      resolveRecipient: async (_client, user) => {
        if (!isActiveOccurrenceTutor(user.tutorId ?? undefined, user)) {
          return null;
        }
        const destination = interviewReminderDestination(
          panelTutorIds,
          row.requestedTutorId,
          user.tutorId,
        );
        if (!destination) return null;
        return {
          role: "other",
          fingerprint: hash([
            kind,
            row.id,
            row.name,
            startsAt.toISOString(),
            timeZone,
            tutors,
            destination,
          ]),
          label: { en: interviewLabel, zh: interviewLabel },
          destination,
        };
      },
    };
  }
  if (kind === "meeting") {
    const row = await client.tutorMeeting.findUnique({
      where: { id: sourceId },
      select: { id: true, title: true, date: true },
    });
    if (row?.date.getTime() !== startsAt.getTime()) return null;
    const meetingLabel = safeLabel(row.title);
    const meetingFingerprint = hash([
      kind,
      row.id,
      row.title,
      startsAt.toISOString(),
      timeZone,
    ]);
    return {
      userWhere: {
        ...activeTutor,
        tutor: {
          status: "ACTIVE",
          meetingAttendances: {
            none: { meetingId: sourceId, status: "EXCUSED_ABSENT" },
          },
        },
      },
      resolveRecipient: async () => ({
        role: "other",
        fingerprint: meetingFingerprint,
        label: { en: meetingLabel, zh: meetingLabel },
        destination: "/schedule#tutor-meetings",
      }),
    };
  }
  if (
    !(await tutoringAllowed(
      client,
      startsAt,
      timeZone,
      kind === "tutoring_cohort",
    ))
  ) {
    return null;
  }
  if (kind === "tutoring_cohort") {
    return datedOccurrence(
      client,
      sourceId,
      startsAt,
      timeZone,
      readOnly,
      preloadedCohort,
    );
  }
  const pairingInclude = {
    term: true,
    tutor: { select: { status: true, englishName: true } },
    room: { select: { name: true } },
    tutees: {
      include: {
        tutee: {
          select: {
            id: true,
            englishName: true,
            status: true,
            user: { select: { id: true } },
          },
        },
      },
    },
  } satisfies Prisma.PairingInclude;
  let pairings: Prisma.PairingGetPayload<{ include: typeof pairingInclude }>[];
  if (kind === "tutoring") {
    const superseded = await supersededPairingIds(client, [sourceId]);
    if (superseded.includes(sourceId)) return null;
    pairings = await client.pairing.findMany({
      where: { id: sourceId, groupId: null },
      orderBy: { id: "asc" },
      include: pairingInclude,
    });
  } else {
    const candidates = await client.pairing.findMany({
      where: { groupId: sourceId },
      orderBy: { id: "asc" },
      include: pairingInclude,
    });
    if (!candidates.length) return null;
    const superseded = new Set(
      await supersededPairingIds(
        client,
        candidates.map((row) => row.id),
      ),
    );
    pairings = candidates.filter((row) => !superseded.has(row.id));
  }
  if (!pairings.length) return null;
  const wall = programDateTimeInput(startsAt, timeZone);
  const date = wall.slice(0, 10);
  const weekday = (await resolveSchoolDay(client, date))
    .effectiveTimetableWeekday;
  const minute = Number(wall.slice(11, 13)) * 60 + Number(wall.slice(14, 16));
  const first = pairings[0]!;
  // Any regular publication owns the original occurrence, even after cancellation
  // or a move. Never resurrect its superseded weekly time or original roster.
  if (
    await client.sessionPlan.count({
      where: {
        originalDate: date,
        kind: "REGULAR",
        assignments: {
          some: {
            pairingId: {
              in: await pairingEvidenceIds(
                client,
                pairings.map((row) => row.id),
              ),
            },
          },
        },
      },
    })
  ) {
    return null;
  }
  // A malformed/partly edited group is not an authoritative shared occurrence.
  if (
    pairings.some((row) => {
      const startDateKey = termDateKey(row.term.startDate);
      const endDateKey = termDateKey(row.term.endDate);
      return (
        !row.scheduleConfirmed ||
        !row.term.active ||
        row.tutor.status !== "ACTIVE" ||
        row.tutorId !== first.tutorId ||
        row.termId !== first.termId ||
        row.dayOfWeek !== weekday ||
        row.startMin !== minute ||
        row.endMin !== first.endMin ||
        !Number.isInteger(row.endMin) ||
        row.endMin <= row.startMin ||
        row.endMin > 1440 ||
        Boolean(row.scheduleEffectiveFrom && date < row.scheduleEffectiveFrom) ||
        (startDateKey !== null && date < startDateKey) ||
        (endDateKey !== null && date > endDateKey)
      );
    })
  ) {
    return null;
  }
  let endsAt: Date;
  try {
    if (parseProgramDateTime(wall, timeZone).getTime() !== startsAt.getTime()) {
      return null;
    }
    endsAt =
      first.endMin === 1440
        ? programDayStart(shiftCalendarDateKey(date, 1), timeZone)
        : parseProgramDateTime(
            `${date}T${String(Math.floor(first.endMin / 60)).padStart(2, "0")}:${String(first.endMin % 60).padStart(2, "0")}`,
            timeZone,
          );
  } catch {
    return null;
  }
  if (endsAt <= startsAt) return null;
  const schedules = refreshSchedules ?? (await loadRefreshSchedules(client));
  if (
    sessionRefreshSuppressed(
      { startsAt, endsAt },
      schedules.get(first.termId),
      now,
    )
  ) {
    return null;
  }
  const students = [
    ...new Set(
      pairings.flatMap((row) =>
        row.tutees
          .filter((item) => item.tutee.status === "ACTIVE")
          .map((item) => item.tuteeId),
      ),
    ),
  ].sort();
  if (!students.length) return null;
  // Attendance stores the school-date label as a UTC date, not the occurrence
  // instant. Missing attendance is unknown; only explicit absence/rescheduling
  // on this assignment/date/overlapping block suppresses the whole reminder.
  if (
    await isRecurringPairingSuppressedByAttendance(client, {
      pairingIds: pairings.map((row) => row.id),
      tutorId: first.tutorId,
      date,
      startMin: first.startMin,
      endMin: first.endMin,
      studentIds: students,
    })
  ) {
    return null;
  }
  const owners = await client.studentProfileOwnership.findMany({
    where: { tuteeId: { in: students } },
    select: { userId: true, tuteeId: true },
  });
  const studentSet = new Set(students);
  const ownedTuteesByUserId = new Map<string, Set<string>>();
  const addOwnedTutee = (userId: string, tuteeId: string) => {
    if (!studentSet.has(tuteeId)) return;
    let bucket = ownedTuteesByUserId.get(userId);
    if (!bucket) {
      bucket = new Set();
      ownedTuteesByUserId.set(userId, bucket);
    }
    bucket.add(tuteeId);
  };
  for (const owner of owners) {
    if (typeof owner.tuteeId === "string") {
      addOwnedTutee(owner.userId, owner.tuteeId);
    }
  }
  const currentOwners = pairings.flatMap((row) =>
    row.tutees
      .filter((item) => studentSet.has(item.tuteeId))
      .flatMap((item) => {
        if (!item.tutee.user) return [];
        addOwnedTutee(item.tutee.user.id, item.tuteeId);
        return [item.tutee.user.id];
      }),
  );
  const tutorSubjectLabel = formatSubjectLabel(
    pairings.map((row) => row.subject),
  );
  const tutorName = safeLabel(first.tutor.englishName).slice(0, 80);
  const room = first.room ? safeLabel(first.room.name).slice(0, 80) : "";
  const studentNames = [
    ...new Set(
      pairings.flatMap((row) =>
        row.tutees
          .filter((item) => studentSet.has(item.tuteeId))
          .map((item) => safeLabel(item.tutee.englishName).slice(0, 80)),
      ),
    ),
  ];
  const studentLabel =
    studentNames.slice(0, 3).join(", ") +
    (studentNames.length > 3 ? ` (+${studentNames.length - 3})` : "");
  const tutorDetail = {
    en: `${tutorSubjectLabel.en} with ${studentLabel}${room ? ` · Room ${room}` : ""}`,
    zh: `${tutorSubjectLabel.zh}（学习伙伴：${studentLabel}${room ? `；教室 ${room}` : ""}）`,
  };
  const tutorFingerprint = hash([
    kind,
    "tutor",
    sourceId,
    startsAt.toISOString(),
    timeZone,
    pairings.map((row) => [
      row.id,
      row.tutorId,
      row.termId,
      row.subject,
      row.endMin,
      row.roomId,
    ]),
    students,
    tutorDetail,
  ]);
  return {
    userWhere: {
      OR: [
        { ...activeTutor, tutorId: first.tutorId },
        {
          tuteeMember: true,
          OR: [
            { studentId: { in: students } },
            {
              id: {
                in: [
                  ...new Set([
                    ...owners.map((owner) => owner.userId),
                    ...currentOwners,
                  ]),
                ],
              },
            },
          ],
        },
      ],
    },
    resolveRecipient: async (dbClient, user) => {
      if (isActiveOccurrenceTutor(first.tutorId, user)) {
        return {
          role: "tutor",
          fingerprint: tutorFingerprint,
          label: tutorDetail,
          destination: "/schedule#sessions",
        };
      }
      if (!(await canUseTuteeReminderRole(dbClient, user))) return null;
      const recipientTuteeIdSet = new Set<string>(
        ownedTuteesByUserId.get(user.id) ?? [],
      );
      if (user.studentId && studentSet.has(user.studentId)) {
        recipientTuteeIdSet.add(user.studentId);
      }
      const recipientTuteeIds = [...recipientTuteeIdSet].sort();
      if (!recipientTuteeIds.length) return null;
      const ownPairings = pairings.filter((row) =>
        row.tutees.some(
          (item) =>
            item.tutee.status === "ACTIVE" &&
            recipientTuteeIdSet.has(item.tuteeId),
        ),
      );
      if (!ownPairings.length) return null;
      const ownSubjectLabel = formatSubjectLabel(
        ownPairings.map((row) => row.subject),
      );
      const tuteeLabel = {
        en: `${ownSubjectLabel.en} with ${tutorName}${room ? ` · Room ${room}` : ""}`,
        zh: `${ownSubjectLabel.zh}（辅导伙伴：${tutorName}${room ? `；教室 ${room}` : ""}）`,
      };
      const tuteeFingerprint = hash([
        kind,
        "tutee",
        sourceId,
        startsAt.toISOString(),
        timeZone,
        ownPairings.map((row) => [
          row.id,
          row.tutorId,
          row.termId,
          row.subject,
          row.endMin,
          row.roomId,
        ]),
        recipientTuteeIds,
        tuteeLabel,
      ]);
      return {
        role: "tutee",
        fingerprint: tuteeFingerprint,
        label: tuteeLabel,
        destination: "/student?view=schedule#sessions",
      };
    },
  };
}
