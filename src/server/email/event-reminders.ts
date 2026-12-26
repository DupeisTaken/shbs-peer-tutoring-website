import { createHash } from "node:crypto";
import { z } from "zod";
import type { Prisma } from "../../../generated/prisma";
import { db } from "~/server/db";
import type { DomainDb } from "~/server/transactions";
import {
  parseProgramDateTime,
  programDateKey,
  programDateTimeInput,
  programDayStart,
} from "~/lib/program-time";
import {
  filterPlanSubjectsForTutees,
  isEffectiveTuteeExcuse,
  shiftCalendarDateKey,
} from "~/lib/tutee-excuse";
import { portalAccess } from "~/lib/portal-access";
import { effectiveNotificationPreference, notificationLockFor } from "~/lib/notification-categories";
import { findAccountPolicy } from "~/server/policy-acceptance";
import { getFeatures } from "~/server/program/features";
import { resolveSchoolCalendarDay } from "~/lib/school-calendar";
import { pairingEvidenceIds, supersededPairingIds } from "~/server/participant-execution";
import { assignmentRoster } from "~/lib/session-planning";
import { readCurrentSessionReminderCohort } from "~/server/session-planning";
import {
  readSessionRefreshSchedules,
  sessionRefreshSuppressed,
  type SessionRefreshSchedule,
} from "~/server/session-planning/refresh-boundary";

export const REMINDER_LEADS = [1440, 60] as const;
export const REMINDER_LATE_MS = 10 * 60_000;
const PAGE_SIZE = 100;
const kinds = [
  "interview",
  "meeting",
  "tutoring",
  "tutoring_group",
  "tutoring_cohort",
] as const;
type Kind = (typeof kinds)[number];
const contextSchema = z.object({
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
type ReminderContext = z.infer<typeof contextSchema>;
/** Only immutable, validated source selectors may choose admission locks. */
export function eventReminderSource(context: unknown) {
  const result = contextSchema.safeParse(context);
  return result.success ? result.data : null;
}
const hash = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
const safeLabel = (value: string) =>
  value.replace(/\s+/g, " ").trim().slice(0, 160);
const eventFor = (kind: Kind) =>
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
    ReminderContext,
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

const accountInclude = {
  emails: true,
  notificationPreferences: { where: { category: "reminders" } },
  schoolDeparture: true,
  tutor: { select: { status: true } },
} satisfies Prisma.UserInclude;
type Account = Omit<
  Prisma.UserGetPayload<{ include: typeof accountInclude }>,
  "passwordHash"
>;
function accountWhere(locks?: unknown): Prisma.UserWhereInput { return {
  AND: notificationLockFor(locks, "reminders").emailLocked ? [] : [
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
}; }
const activeTutor = {
  tutorAccessRevoked: false,
  tutor: { status: "ACTIVE" },
} satisfies Prisma.UserWhereInput;

function addresses(user: Account, locks?: unknown) {
  if (
    !effectiveNotificationPreference(
      user,
      "reminders",
      user.notificationPreferences,
      locks,
    ).emailEnabled ||
    !portalAccess(user).canParticipate
  )
    return [];
  return user.emails
    .filter(
      (address) =>
        address.verifiedAt &&
        (address.email === user.email || user.emailSecondaryRecipients),
    )
    .map((address) => address.email);
}

type ResolvedRecipient = {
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

type Occurrence = {
  userWhere: Prisma.UserWhereInput;
  recurrence?: ReminderContext["recurrence"];
  resolveRecipient: (
    client: DomainDb,
    user: Account,
  ) => Promise<ResolvedRecipient | null>;
};

function isActiveOccurrenceTutor(tutorId: string | undefined, user: Account) {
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

async function canUseTuteeRole(client: DomainDb, user: Account) {
  if (!user.tuteeMember) return false;
  // Match the production tutee consent boundary (trpc.ts / student/layout.tsx /
  // session-planning/index.ts / session-planning-calendar.ts): dual-role accounts
  // (user.tutorId != null, even if tutor access is revoked or inactive) must accept
  // tutee-policy before receiving tutee-role event reminders.
  if (!user.tutorId) return true;
  return Boolean(await findAccountPolicy(client, user.id, "tutee-policy"));
}

/** Term `startDate`/`endDate` are stored as calendar dates (UTC midnight, e.g.
 * `2026-06-30T00:00:00.000Z`). Extracting the UTC `YYYY-MM-DD` key preserves the
 * intended calendar date across both positive-offset (`Asia/Shanghai`) and
 * negative-offset/DST (`America/New_York`) time zones, where converting UTC
 * midnight to program-local time would shift the bound backward by a day. */
function termDateKey(value: Date | null | undefined): string | null {
  if (!value || !Number.isFinite(value.getTime())) return null;
  return value.toISOString().slice(0, 10);
}

async function loadRefreshSchedules(
  client: DomainDb,
): Promise<ReadonlyMap<string, SessionRefreshSchedule>> {
  if (typeof client.scheduledProgramRefresh?.findMany !== "function") {
    return new Map();
  }
  return readSessionRefreshSchedules(client);
}

async function schoolDay(client: DomainDb, date: string) {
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
  if (!dated && !(await schoolDay(client, date)).isSchoolDay) return false;
  // Dated commitments already pass the exact affirmative exception gate. Legacy
  // recurrence has no consent evidence and stays suppressed by any active range.
  return !(await client.programCalendarDay.count({
    where: { active: true, date: { lte: date }, endDate: { gte: date },
      ...(dated ? { schedulingEffect: "NOTICE" } : {}) },
  }));
}

type PreloadedReminderCohort = NonNullable<
  Awaited<ReturnType<typeof readCurrentSessionReminderCohort>>
>;

async function datedOccurrence(
  client: DomainDb,
  sourceId: string,
  startsAt: Date,
  timeZone: string,
  readOnly = false,
  preloadedCohort?: PreloadedReminderCohort | null,
): Promise<Occurrence | null> {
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
  )
    return null;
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
        person.tutee.status === "ACTIVE",
    )
    .sort((a, b) => a.person.tuteeId.localeCompare(b.person.tuteeId));
  if (!scheduledParticipants.length) return null;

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
    const participantIds = scheduledParticipants.map(({ person }) => person.id);
    if (typeof client.sessionParticipantExecution?.findMany === "function") {
      const mappings = await client.sessionParticipantExecution.findMany({
        where: { participantId: { in: participantIds } },
        select: { participantId: true, tuteeId: true },
      });
      for (const mapping of mappings) {
        executionByParticipantId.set(mapping.participantId, mapping.tuteeId);
      }
    }
    if (
      !alignedEvidence &&
      typeof client.sessionPlanParticipant?.findMany === "function"
    ) {
      const originals = await client.sessionPlanParticipant.findMany({
        where: { id: { in: participantIds } },
        select: { id: true, tuteeId: true },
      });
      for (const row of originals) {
        dbOriginalByParticipantId.set(row.id, row.tuteeId);
      }
    }
  }

  const scheduledEntries = scheduledParticipants.map(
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
  const activeEntries = scheduledEntries.filter(({ identityIds }) => {
    for (const id of identityIds) {
      if (excusedTuteeIds.has(id)) {
        for (const excludedId of identityIds) {
          excludedIdentityIds.add(excludedId);
        }
        return false;
      }
    }
    return true;
  });
  if (!activeEntries.length) return null;

  const participants = activeEntries.map(({ person }) => person);
  const students = participants.map((person) => person.tuteeId);
  const attendanceTuteeIds = [
    ...new Set([
      ...activeEntries.flatMap(({ identityIds }) => [...identityIds]),
      ...(!alignedEvidence
        ? cohort.evidence.tuteeIds.filter((id) => !excludedIdentityIds.has(id))
        : []),
    ]),
  ];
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
  const dayStart = new Date(`${cohort.date}T00:00:00Z`);
  if (
    await client.session.count({
      where: {
        date: { gte: dayStart, lt: new Date(dayStart.getTime() + 86_400_000) },
        AND: [
          {
            OR: [
              // Exact dated cohort record suppresses regardless of recorded window (including 00:00–00:00).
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
                    tuteeId: { in: attendanceTuteeIds },
                    status: { in: ["EXCUSED_ABSENT", "UNEXCUSED_ABSENT"] },
                  },
                },
              },
            ],
          },
        ],
      },
    })
  )
    return null;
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
  let recurrence: ReminderContext["recurrence"];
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
      if (!(await canUseTuteeRole(dbClient, user))) return null;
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
async function occurrence(
  client: DomainDb,
  kind: Kind,
  sourceId: string,
  startsAt: Date,
  timeZone: string,
  readOnly = false,
  preloadedCohort?: PreloadedReminderCohort | null,
  now = new Date(),
  refreshSchedules?: ReadonlyMap<string, SessionRefreshSchedule>,
): Promise<Occurrence | null> {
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
  if (!(await tutoringAllowed(client, startsAt, timeZone, kind === "tutoring_cohort"))) return null;
  if (kind === "tutoring_cohort")
    return datedOccurrence(
      client,
      sourceId,
      startsAt,
      timeZone,
      readOnly,
      preloadedCohort,
    );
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
  const weekday = (await schoolDay(client, date)).effectiveTimetableWeekday;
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
          some: { pairingId: { in: await pairingEvidenceIds(client, pairings.map((row) => row.id)) } },
        },
      },
    })
  )
    return null;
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
  )
    return null;
  let endsAt: Date;
  try {
    if (parseProgramDateTime(wall, timeZone).getTime() !== startsAt.getTime())
      return null;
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
  )
    return null;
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
  const dayStart = new Date(`${date}T00:00:00Z`);
  if (
    await client.session.count({
      where: {
        pairingId: { in: pairings.map((row) => row.id) },
        tutorId: first.tutorId,
        date: { gte: dayStart, lt: new Date(dayStart.getTime() + 86_400_000) },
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
    })
  )
    return null;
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
      if (!(await canUseTuteeRole(dbClient, user))) return null;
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

function detail(
  kind: Kind,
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

async function enqueueOccurrence(
  client: DomainDb,
  kind: Kind,
  sourceId: string,
  startsAt: Date,
  timeZone: string,
  now: Date,
  locks?: unknown,
  refreshSchedules?: ReadonlyMap<string, SessionRefreshSchedule>,
) {
  const due = REMINDER_LEADS.filter((lead) =>
    reminderIsDue(startsAt, lead, now),
  );
  if (!due.length) return 0;
  const current = await occurrence(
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
    const users = await client.user.findMany({
      where: { AND: [accountWhere(locks), current.userWhere] },
      include: accountInclude,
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
      context: ReminderContext;
      reminderKey: string;
      destination: ResolvedRecipient["destination"];
      availableAt: Date;
    }> = [];
    for (const user of users) {
      const recipients = addresses(user, locks);
      if (!recipients.length) continue;
      const resolved = await current.resolveRecipient(client, user);
      if (!resolved) continue;
      for (const leadMinutes of due) {
        const context: ReminderContext = {
          kind,
          sourceId,
          startsAt: startsAt.toISOString(),
          timeZone,
          leadMinutes,
          fingerprint: resolved.fingerprint,
          ...(current.recurrence ? { recurrence: current.recurrence } : {}),
          emailDetail: detail(kind, resolved.label, leadMinutes),
        };
        for (const recipient of recipients) {
          pageDeliveries.push({
            userId: user.id,
            recipient,
            category: "reminder",
            preferenceTopic: "reminders",
            event: eventFor(kind),
            context,
            reminderKey: reminderKey(context, user.id, recipient),
            destination: resolved.destination,
            availableAt: now,
          });
        }
      }
    }
    const createdCount = pageDeliveries.length
      ? (
          await client.emailDelivery.createMany({
            data: pageDeliveries,
            skipDuplicates: true,
          })
        ).count
      : 0;
    queued += createdCount;
    if (createdCount < pageDeliveries.length) {
      // Refresh only unattempted, unleased snapshots that are either SKIPPED
      // (e.g., excuse cancelled or tutee-policy accepted within the grace window)
      // or PENDING with a changed per-recipient fingerprint. One indexed lookup
      // avoids N per-delivery UPDATE queries on repeat sweeps when unchanged.
      let toRefresh = pageDeliveries;
      if (typeof client.emailDelivery.findMany === "function") {
        const existingRows = await client.emailDelivery.findMany({
          where: {
            reminderKey: {
              in: pageDeliveries.map((delivery) => delivery.reminderKey),
            },
            status: { in: ["PENDING", "SKIPPED"] },
            leaseUntil: null,
            attemptStartedAt: null,
          },
          select: { reminderKey: true, status: true, context: true },
        });
        const desiredByKey = new Map(
          pageDeliveries.map((delivery) => [
            delivery.reminderKey,
            delivery.context.fingerprint,
          ]),
        );
        const staleKeys = new Set<string>();
        for (const row of existingRows) {
          if (!row.reminderKey) continue;
          const storedFingerprint =
            row.context &&
            typeof row.context === "object" &&
            "fingerprint" in row.context &&
            typeof (row.context as { fingerprint?: unknown }).fingerprint ===
              "string"
              ? (row.context as { fingerprint: string }).fingerprint
              : null;
          if (
            row.status === "SKIPPED" ||
            storedFingerprint !== desiredByKey.get(row.reminderKey)
          ) {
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
        // Refresh obsolete unsent snapshots or revive unattempted SKIPPED rows
        // at the same occurrence, but never mutate a leased/in-flight/attempted
        // or accepted message and never resend SENT.
        queued += (
          await client.emailDelivery.updateMany({
            where: {
              reminderKey: delivery.reminderKey,
              leaseUntil: null,
              attemptStartedAt: null,
              OR: [
                { status: "SKIPPED" },
                {
                  status: "PENDING",
                  NOT: {
                    context: {
                      path: ["fingerprint"],
                      equals: delivery.context.fingerprint,
                    },
                  },
                },
              ],
            },
            data: {
              context: delivery.context,
              destination: delivery.destination,
              status: "PENDING",
              completedAt: null,
              availableAt: now,
              attempts: 0,
              lastError: null,
            },
          })
        ).count;
      }
    }
    cursor = users.length === PAGE_SIZE ? users.at(-1)!.id : undefined;
  } while (cursor);
  return queued;
}

/** Cursor pages are consumed serially. Date windows bound the scan to currently
 * due thresholds; there is no fixed first-page limit that starves later records. */
export async function queueEventReminders(
  client: DomainDb = db,
  now = new Date(),
) {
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
      { enabled: boolean; hasDueNonRecurring: boolean; hasDueRecurring: boolean }[]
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
    if (probe && (!probe.enabled || (!probe.hasDueNonRecurring && !probe.hasDueRecurring))) {
      return 0;
    }
  }
  const settings = await client.programSettings.findUnique({
    where: { id: "program" },
  });
  if (!settings?.emailNotificationsEnabled) return 0;
  const timeZone = settings.timeZone;
  let queued = 0;
  for (const kind of ["interview", "meeting"] as const) {
    let cursor: string | undefined;
    do {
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
      for (const row of rows)
        queued += await enqueueOccurrence(
          client,
          kind,
          row.id,
          row.date,
          timeZone,
          now,
          settings.notificationLocks,
        );
      cursor = rows.length === PAGE_SIZE ? rows.at(-1)!.id : undefined;
    } while (cursor);
  }
  let cohortCursor: string | undefined;
  do {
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
    for (const cohort of cohorts)
      queued += await enqueueOccurrence(
        client,
        "tutoring_cohort",
        cohort.id,
        cohort.startsAt,
        cohort.plan.timeZone,
        now,
        settings.notificationLocks,
      );
    cohortCursor =
      cohorts.length === PAGE_SIZE ? cohorts.at(-1)!.id : undefined;
  } while (cohortCursor);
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
      const gte = date === startDate ? Math.max(0, wallMinute(range.gte) - pad) : 0;
      const lte = date === endDate ? Math.min(1439, wallMinute(range.lte) + pad) : 1439;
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
    const weekday = (await schoolDay(client, date)).effectiveTimetableWeekday;
    if (weekday === null) continue;
    const minRanges = dateStartMinRanges(date);
    if (!minRanges.length) continue;
    supersededIds ??= await supersededPairingIds(client);
    refreshSchedules ??= await loadRefreshSchedules(client);
    let cursor: string | undefined;
    do {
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
        const key = `${date}:${row.groupId ?? row.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        if (
          !Number.isInteger(row.startMin) ||
          row.startMin < 0 ||
          row.startMin >= 1440
        )
          continue;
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
  const parsed = contextSchema.safeParse(row.context);
  if (!parsed.success || !row.userId) return false;
  const context = parsed.data;
  if (
    row.event !== eventFor(context.kind) ||
    row.reminderKey !== reminderKey(context, row.userId, row.recipient) ||
    !reminderIsDue(new Date(context.startsAt), context.leadMinutes, now)
  )
    return false;
  const settings = await client.programSettings.findUnique({
    where: { id: "program" },
  });
  if (
    !settings?.emailNotificationsEnabled ||
    (context.kind !== "tutoring_cohort" &&
      settings.timeZone !== context.timeZone)
  )
    return false;
  const current = await occurrence(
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
  if (JSON.stringify(current.recurrence) !== JSON.stringify(context.recurrence))
    return false;
  const user = await client.user.findFirst({
    where: { AND: [{ id: row.userId }, accountWhere(settings.notificationLocks), current.userWhere] },
    include: accountInclude,
  });
  if (
    !user ||
    !addresses(user, settings.notificationLocks).includes(row.recipient)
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
        detail(
          context.kind,
          resolved.label,
          context.leadMinutes,
        ),
      )
  );
}
